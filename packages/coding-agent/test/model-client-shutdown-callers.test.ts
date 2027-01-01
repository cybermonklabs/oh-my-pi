import { afterAll, afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { mnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionExclusiveStopError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { isRecord, postmortem, readJsonl, removeWithRetries, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import * as telemetryExport from "../src/telemetry-export";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP, LeanSessionKit } from "./helpers/sdk-lean-session";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

// The process exit's dispose of a `createAgentSession` session shuts down the process-wide model clients after the
// session's own dispose closed its transcript, so a client that fails to shut down loses nothing of the session. Each
// mode that ends the process that way, and a startup that fails its tools check, reports such a failure and exits as
// it would without it. A store failure or an exclusive stop that comes with it ends the mode as it would alone. Each
// row drives the client's failure through a real dispose: the embedding client's `terminate` rejects. The rows import
// nothing that the caller fixes add, so each runs on a tree without them and fails there only at what it checks.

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
});

describe("RPC mode when a model client fails to shut down at the process exit", () => {
	/**
	 * Runs the RPC agent of `model-client-shutdown-rpc-agent.ts` until it exits: its input closes at once, which ends
	 * it with the process exit's dispose. `store: "broken"` makes its store keep failing too.
	 */
	const runAgent = async (store?: "broken") => {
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
});

describe("startup when the tools check fails and a model client fails to shut down", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		resetProcessState();
		// `runRootCommand` registers the CLI's extension roots process-wide.
		clearOmpExtensionCliRoots();
	});

	it("rejects with the usage error and reports the client's failure on stderr", async () => {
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
		failEmbeddingShutdown();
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

			// The startup made its session and disposed it after the tools check failed.
			expect(session?.isDisposed).toBe(true);

			expect(error).toBeInstanceOf(CliUsageError);
			expect((error as Error).message).toContain("no_such_tool");
			expect(output.stderr()).toContain(CLIENT_FAILURE);
		} finally {
			authStorage.close();
		}
	});
});
