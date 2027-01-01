import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { effectsSettings } from "@oh-my-pi/pi-coding-agent/config/registry";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { LspSession, lspSessionOwners } from "@oh-my-pi/pi-coding-agent/lsp/session";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { closeSession, runProcessExitTeardown } from "@oh-my-pi/pi-coding-agent/registry/session-close";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** An extension that counts the `session_shutdown` events it gets: the session's own dispose sends one. */
function shutdownCounter(): { extension: ExtensionFactory; count: () => number } {
	let count = 0;
	const extension: ExtensionFactory = pi => {
		pi.on("session_shutdown", () => {
			count++;
		});
	};
	return { extension, count: () => count };
}

/** What `promise` rejects with; `undefined` when it resolves. */
function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
}

/** `error` is one AggregateError of exactly `expected`, in that order, whose message names each. */
function expectAggregateOf(error: unknown, expected: Error[]): void {
	expect(error).toBeInstanceOf(AggregateError);
	const aggregate = error as AggregateError;
	expect(aggregate.errors).toHaveLength(expected.length);
	for (const [index, failure] of expected.entries()) {
		expect(aggregate.errors[index]).toBe(failure);
		expect(aggregate.message).toContain(failure.message);
	}
}

// `createAgentSession` ends a session with steps before the session's own dispose: the LSP session's dispose, and for
// a top-level agent the suspension of its Vibe scope and then the global agent lifecycle's teardown (a dispose, the
// process exit) or the release of the session's own subagents (`closeSession`). Releases of what the session bound
// follow. Each step runs whatever the steps before it threw, and the caller gets every error: one as it is, several
// in one AggregateError in step order.
describe("createAgentSession end of a session when a step before its own dispose throws", () => {
	const kit = new LeanSessionKit("pi-sdk-end-session-dispose-");

	afterEach(async () => {
		vi.restoreAllMocks();
		await kit.disposeSessions();
		// A close leaves the process exit's teardown due.
		await runProcessExitTeardown();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/**
	 * A top-level session whose end can be seen. `close` is the transcript's close, which the session's own dispose does
	 * near its end, after it detaches the agent; `suspend`, `lifecycleDispose`, `releaseDescendants` and `unregister`
	 * watch the other steps (each calls through until a row makes it throw). `expectOwnDisposeRan` checks that the
	 * session's own dispose ran to its end: one `session_shutdown`, one close. `previousEffects` is the instance that
	 * drove the setting effects before the session bound its own.
	 */
	const start = async () => {
		const shutdowns = shutdownCounter();
		const previousEffects = effectsSettings();
		const session = await kit.start({ extensions: [shutdowns.extension] });
		const lsp = lspSessionOwners.get(session);
		if (!lsp) throw new Error("Expected createAgentSession to record the session's LSP session");
		const lifecycle = AgentLifecycleManager.global();
		const spies = {
			close: vi.spyOn(session.sessionManager, "close"),
			suspend: vi.spyOn(VibeSessionRegistry.global(), "suspendScope"),
			lifecycleDispose: vi.spyOn(lifecycle, "dispose"),
			releaseDescendants: vi.spyOn(lifecycle, "releaseDescendants"),
			unregister: vi.spyOn(AgentRegistry.global(), "unregister"),
		};
		const expectOwnDisposeRan = () => {
			expect(shutdowns.count()).toBe(1);
			expect(spies.close).toHaveBeenCalledTimes(1);
		};
		return { session, lsp, previousEffects, ...spies, expectOwnDisposeRan };
	};

	it("runs every step and the session's own dispose when no step throws", async () => {
		const started = await start();

		await started.session.dispose();

		expect(started.suspend).toHaveBeenCalledTimes(1);
		expect(started.lifecycleDispose).toHaveBeenCalledTimes(1);
		started.expectOwnDisposeRan();
	});

	it("runs the session's own dispose when the LSP session's dispose throws, and rejects with its error", async () => {
		const started = await start();
		const failure = new Error("LSP session dispose failed");
		vi.spyOn(started.lsp, "dispose").mockRejectedValue(failure);

		await expect(started.session.dispose()).rejects.toBe(failure);

		started.expectOwnDisposeRan();
	});

	it("runs the session's own dispose when the Vibe suspension throws, and rejects with its error", async () => {
		const started = await start();
		const failure = new Error("Vibe scope suspension failed");
		started.suspend.mockRejectedValue(failure);

		await expect(started.session.dispose()).rejects.toBe(failure);

		started.expectOwnDisposeRan();
	});

	it("runs the session's own dispose when the lifecycle's teardown throws, and rejects with its error", async () => {
		const started = await start();
		const failure = new Error("agent lifecycle teardown failed");
		started.lifecycleDispose.mockRejectedValue(failure);

		await expect(started.session.dispose()).rejects.toBe(failure);

		started.expectOwnDisposeRan();
	});

	it("runs every step and the session's own dispose on a close when no step throws", async () => {
		const started = await start();

		await closeSession(started.session);

		expect(started.suspend).toHaveBeenCalledTimes(1);
		expect(started.releaseDescendants).toHaveBeenCalledTimes(1);
		started.expectOwnDisposeRan();
	});

	it("runs the session's own dispose on a close when releasing subagents throws, and rejects with it", async () => {
		const started = await start();
		const failure = new Error("subagent release failed");
		started.releaseDescendants.mockRejectedValue(failure);

		await expect(closeSession(started.session)).rejects.toBe(failure);

		started.expectOwnDisposeRan();
	});

	it("rejects with the session's own dispose error when only that dispose throws", async () => {
		const started = await start();
		const failure = new Error("transcript close failed");
		started.close.mockRejectedValueOnce(failure);

		await expect(started.session.dispose()).rejects.toBe(failure);

		started.expectOwnDisposeRan();
	});

	it("rejects with both errors, the step's first, when a step and the session's own dispose both throw", async () => {
		const started = await start();
		const stepFailure = new Error("LSP session dispose failed");
		const disposeFailure = new Error("transcript close failed");
		vi.spyOn(started.lsp, "dispose").mockRejectedValue(stepFailure);
		started.close.mockRejectedValueOnce(disposeFailure);

		const error = await rejectionOf(started.session.dispose());

		expectAggregateOf(error, [stepFailure, disposeFailure]);
		started.expectOwnDisposeRan();
	});

	it("runs the Vibe suspension and the lifecycle's teardown when the LSP session's dispose throws", async () => {
		const started = await start();
		const failure = new Error("LSP session dispose failed");
		vi.spyOn(started.lsp, "dispose").mockRejectedValue(failure);

		await expect(started.session.dispose()).rejects.toBe(failure);

		expect(started.suspend).toHaveBeenCalledTimes(1);
		expect(started.lifecycleDispose).toHaveBeenCalledTimes(1);
		started.expectOwnDisposeRan();
	});

	it("runs the lifecycle's teardown when the Vibe suspension throws", async () => {
		const started = await start();
		const failure = new Error("Vibe scope suspension failed");
		started.suspend.mockRejectedValue(failure);

		await expect(started.session.dispose()).rejects.toBe(failure);

		expect(started.lifecycleDispose).toHaveBeenCalledTimes(1);
		started.expectOwnDisposeRan();
	});

	it("releases the subagents on a close when the LSP session's dispose throws", async () => {
		const started = await start();
		const failure = new Error("LSP session dispose failed");
		vi.spyOn(started.lsp, "dispose").mockRejectedValue(failure);

		await expect(closeSession(started.session)).rejects.toBe(failure);

		expect(started.suspend).toHaveBeenCalledTimes(1);
		expect(started.releaseDescendants).toHaveBeenCalledTimes(1);
		started.expectOwnDisposeRan();
	});

	it("rejects with every step's error in step order when every step throws", async () => {
		const started = await start();
		const failures = [
			new Error("LSP session dispose failed"),
			new Error("Vibe scope suspension failed"),
			new Error("agent lifecycle teardown failed"),
			new Error("transcript close failed"),
		];
		vi.spyOn(started.lsp, "dispose").mockRejectedValue(failures[0]);
		started.suspend.mockRejectedValue(failures[1]);
		started.lifecycleDispose.mockRejectedValue(failures[2]);
		started.close.mockRejectedValueOnce(failures[3]);

		const error = await rejectionOf(started.session.dispose());

		expectAggregateOf(error, failures);
		started.expectOwnDisposeRan();
	});

	it("releases the session's process state when no step throws", async () => {
		const started = await start();
		expect(effectsSettings()).not.toBe(started.previousEffects);

		await started.session.dispose();

		expect(started.unregister).toHaveBeenCalledTimes(1);
		expect(effectsSettings()).toBe(started.previousEffects);
	});

	it("releases the rest of the process state when the agent's unregister throws, and rejects with it", async () => {
		const started = await start();
		const failure = new Error("agent unregister failed");
		started.unregister.mockImplementation(() => {
			throw failure;
		});

		await expect(started.session.dispose()).rejects.toBe(failure);

		expect(effectsSettings()).toBe(started.previousEffects);
		started.expectOwnDisposeRan();
	});

	it("rejects with a step's error and a release's error, in step order, when both throw", async () => {
		const started = await start();
		const stepFailure = new Error("LSP session dispose failed");
		const releaseFailure = new Error("agent unregister failed");
		vi.spyOn(started.lsp, "dispose").mockRejectedValue(stepFailure);
		started.unregister.mockImplementation(() => {
			throw releaseFailure;
		});

		const error = await rejectionOf(started.session.dispose());

		expectAggregateOf(error, [stepFailure, releaseFailure]);
		expect(effectsSettings()).toBe(started.previousEffects);
		started.expectOwnDisposeRan();
	});
});

// A startup that fails cleans up what it made: the LSP session, and then the session's dispose and the agent's
// registration once the session exists, or else the registration, the job manager and the rest. Each cleanup step
// runs whatever the steps before it threw; the caller gets the startup error.
describe("createAgentSession cleanup after a startup failure when a cleanup step throws", () => {
	const kit = new LeanSessionKit("pi-sdk-startup-cleanup-");

	afterEach(async () => {
		vi.restoreAllMocks();
		await kit.disposeSessions();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/**
	 * Starts a top-level session that fails: `"attach"` after the session exists (the registry refuses to attach it),
	 * `"model-change"` before (the transcript refuses the initial model entry, after the agent is registered).
	 * `lspFailure` makes the LSP session's dispose throw. Returns what the start rejected with, whether the agent was
	 * registered when the startup failed, and what the cleanup did.
	 */
	const failStartup = async (failAt: "attach" | "model-change", lspFailure?: Error) => {
		const shutdowns = shutdownCounter();
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const close = vi.spyOn(sessionManager, "close");
		const jobsDispose = vi.spyOn(AsyncJobManager.prototype, "dispose");
		const registry = AgentRegistry.global();
		let registeredAtFailure = false;
		const startupFailure = new Error("startup failed");
		if (failAt === "attach") {
			vi.spyOn(registry, "attachSession").mockImplementation(() => {
				registeredAtFailure = registry.get(MAIN_AGENT_ID) !== undefined;
				return false;
			});
		} else {
			vi.spyOn(sessionManager, "appendModelChange").mockImplementation(() => {
				registeredAtFailure = registry.get(MAIN_AGENT_ID) !== undefined;
				throw startupFailure;
			});
		}
		if (lspFailure) vi.spyOn(LspSession.prototype, "dispose").mockRejectedValue(lspFailure);

		const error = await rejectionOf(kit.create({ sessionManager, extensions: [shutdowns.extension] }));

		return {
			error,
			startupFailure,
			registeredAtFailure,
			registeredAfter: registry.get(MAIN_AGENT_ID) !== undefined,
			shutdowns: shutdowns.count(),
			close,
			jobsDispose,
		};
	};

	it("disposes the session and unregisters the agent after a failure past the session's creation", async () => {
		const failed = await failStartup("attach");

		expect(failed.error).toBeInstanceOf(Error);
		expect((failed.error as Error).message).toContain("was replaced during session initialization");
		expect(failed.registeredAtFailure).toBe(true);
		expect(failed.shutdowns).toBe(1);
		expect(failed.close).toHaveBeenCalledTimes(1);
		expect(failed.registeredAfter).toBe(false);
	});

	it("disposes the session and unregisters the agent after it when the LSP session's dispose throws", async () => {
		const failed = await failStartup("attach", new Error("LSP session dispose failed"));

		expect((failed.error as Error).message).toContain("was replaced during session initialization");
		expect(failed.registeredAtFailure).toBe(true);
		expect(failed.shutdowns).toBe(1);
		expect(failed.close).toHaveBeenCalledTimes(1);
		expect(failed.registeredAfter).toBe(false);
	});

	it("unregisters the agent and disposes the jobs after a failure before the session's creation", async () => {
		const failed = await failStartup("model-change");

		expect(failed.error).toBe(failed.startupFailure);
		expect(failed.registeredAtFailure).toBe(true);
		expect(failed.jobsDispose).toHaveBeenCalled();
		expect(failed.registeredAfter).toBe(false);
	});

	it("unregisters the agent and disposes the jobs after it when the LSP session's dispose throws", async () => {
		const failed = await failStartup("model-change", new Error("LSP session dispose failed"));

		expect(failed.error).toBe(failed.startupFailure);
		expect(failed.registeredAtFailure).toBe(true);
		expect(failed.jobsDispose).toHaveBeenCalled();
		expect(failed.registeredAfter).toBe(false);
	});
});
