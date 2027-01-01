import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { lspSessionOwners } from "@oh-my-pi/pi-coding-agent/lsp/session";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { closeSession, runProcessExitTeardown } from "@oh-my-pi/pi-coding-agent/registry/session-close";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// `createAgentSession` ends a session with steps before the session's own dispose: the LSP session's dispose, and for
// a top-level agent the suspension of its Vibe scope and then the global agent lifecycle's teardown (a dispose, the
// process exit) or the release of the session's own subagents (`closeSession`). A step that throws must not skip the
// session's own dispose, and the caller must still get the step's error.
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
	 * A top-level session whose own dispose can be seen: its extension counts the `session_shutdown` events it gets,
	 * and `close` is the transcript's close, which that dispose does near its end, after it detaches the agent.
	 * `expectOwnDisposeRan` checks that the session's own dispose ran to its end: one `session_shutdown`, one close.
	 */
	const start = async () => {
		let shutdowns = 0;
		const extension: ExtensionFactory = pi => {
			pi.on("session_shutdown", () => {
				shutdowns++;
			});
		};
		const session = await kit.start({ extensions: [extension] });
		const lsp = lspSessionOwners.get(session);
		if (!lsp) throw new Error("Expected createAgentSession to record the session's LSP session");
		const close = vi.spyOn(session.sessionManager, "close");
		const expectOwnDisposeRan = () => {
			expect(shutdowns).toBe(1);
			expect(close).toHaveBeenCalledTimes(1);
		};
		return { session, lsp, close, expectOwnDisposeRan };
	};

	it("runs the session's own dispose when no step throws", async () => {
		const started = await start();

		await started.session.dispose();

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
		vi.spyOn(VibeSessionRegistry.global(), "suspendScope").mockRejectedValue(failure);

		await expect(started.session.dispose()).rejects.toBe(failure);

		started.expectOwnDisposeRan();
	});

	it("runs the session's own dispose when the lifecycle's teardown throws, and rejects with its error", async () => {
		const started = await start();
		const failure = new Error("agent lifecycle teardown failed");
		vi.spyOn(AgentLifecycleManager.global(), "dispose").mockRejectedValue(failure);

		await expect(started.session.dispose()).rejects.toBe(failure);

		started.expectOwnDisposeRan();
	});

	it("runs the session's own dispose on a close when no step throws", async () => {
		const started = await start();

		await closeSession(started.session);

		started.expectOwnDisposeRan();
	});

	it("runs the session's own dispose on a close when releasing subagents throws, and rejects with it", async () => {
		const started = await start();
		const failure = new Error("subagent release failed");
		vi.spyOn(AgentLifecycleManager.global(), "releaseDescendants").mockRejectedValue(failure);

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

		const error = await started.session.dispose().then(
			() => undefined,
			(reason: unknown) => reason,
		);

		expect(error).toBeInstanceOf(AggregateError);
		const { errors } = error as AggregateError;
		expect(errors).toHaveLength(2);
		expect(errors[0]).toBe(stepFailure);
		expect(errors[1]).toBe(disposeFailure);
		expect((error as AggregateError).message).toContain("LSP session dispose failed");
		expect((error as AggregateError).message).toContain("transcript close failed");
		started.expectOwnDisposeRan();
	});
});
