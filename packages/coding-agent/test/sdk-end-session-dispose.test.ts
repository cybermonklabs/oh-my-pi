import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { LiveImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/live-service";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { effectsSettings } from "@oh-my-pi/pi-coding-agent/config/registry";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { LspSession, lspSessionOwners } from "@oh-my-pi/pi-coding-agent/lsp/session";
import { mnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { AgentIdOwnedError, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { closeSession, runProcessExitTeardown } from "@oh-my-pi/pi-coding-agent/registry/session-close";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { EvalRunner } from "@oh-my-pi/pi-coding-agent/session/eval-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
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

/**
 * `error` is what a model client that failed to shut down at the process exit (`client`, with `failure`) throws: a
 * ModelClientShutdownError that names the client and carries the failure itself as its cause.
 */
function expectModelClientShutdownError(error: unknown, client: string, failure: Error): void {
	expect(error).toBeInstanceOf(Error);
	expect(error).toMatchObject({ name: "ModelClientShutdownError", client });
	expect((error as Error).cause).toBe(failure);
	expect((error as Error).message).toContain(failure.message);
}

// `createAgentSession` ends a session with steps before the session's own dispose: the LSP session's dispose, and for
// a top-level agent the suspension of its Vibe scope and then the global agent lifecycle's teardown (a dispose, the
// process exit) or the release of the session's own subagents (`closeSession`). Releases of what the session bound
// follow: on a dispose the model clients' shutdown first, and each dispose callback once, however many ends overlap.
// Each step runs whatever the steps before it threw, and so does each step inside the session's own dispose up to the
// transcript's close; the caller gets every error: one as it is, several in one AggregateError in step order. A model
// client that fails to shut down, in the session's own dispose or at the process exit, throws a
// ModelClientShutdownError. An end that the session refuses to begin (a project move holds its writers) ends and
// releases nothing.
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

	for (const end of ["dispose", "close"] as const) {
		it(`runs every step and the session's own dispose on a ${end} when a disposer throws`, async () => {
			const started = await start();
			const lspDispose = vi.spyOn(started.lsp, "dispose");
			const failure = new Error("session disposer failed");
			started.session.addDisposer(() => {
				throw failure;
			});

			const ending = end === "dispose" ? started.session.dispose() : closeSession(started.session);
			await expect(ending).rejects.toBe(failure);

			expect(lspDispose).toHaveBeenCalledTimes(1);
			expect(started.suspend).toHaveBeenCalledTimes(1);
			expect(end === "dispose" ? started.lifecycleDispose : started.releaseDescendants).toHaveBeenCalledTimes(1);
			started.expectOwnDisposeRan();
		});
	}

	it("runs the disposers after one that throws as disposal begins", async () => {
		const started = await start();
		const failure = new Error("session disposer failed");
		let laterDisposerRuns = 0;
		started.session.addDisposer(() => {
			throw failure;
		});
		started.session.addDisposer(() => {
			laterDisposerRuns++;
		});

		await expect(started.session.dispose()).rejects.toBe(failure);

		expect(laterDisposerRuns).toBe(1);
		started.expectOwnDisposeRan();
	});

	for (const end of ["dispose", "close"] as const) {
		it(`releases nothing on a ${end} a project move refuses, and each thing once on the ${end} after`, async () => {
			const started = await start();
			const { session } = started;
			const registry = AgentRegistry.global();
			const ref = registry.get(MAIN_AGENT_ID);
			expect(ref?.session).toBe(session);
			const imageServiceDispose = vi.spyOn(LiveImageUrlService.prototype, "dispose");
			const titleTerminate = vi.spyOn(tinyTitleClient, "terminate");
			const endSession = () => (end === "dispose" ? session.dispose() : closeSession(session));
			// An end that went on past the refusal would wait in the session's own dispose for the move: its first step
			// ends the move, so that end still settles, and the checks below see what it ran.
			const lspDispose = vi.spyOn(started.lsp, "dispose").mockImplementation(async () => {
				session.releaseProjectMoveInput();
			});
			session.holdProjectMoveInput();

			const refusal = await rejectionOf(endSession());
			session.releaseProjectMoveInput();

			expect(refusal).toBeInstanceOf(Error);
			expect((refusal as Error).message).toBe("Writer is frozen for a project move");
			expect(session.isDisposed).toBe(false);
			expect(lspDispose).not.toHaveBeenCalled();
			expect(started.suspend).not.toHaveBeenCalled();
			expect(started.lifecycleDispose).not.toHaveBeenCalled();
			expect(started.releaseDescendants).not.toHaveBeenCalled();
			expect(started.close).not.toHaveBeenCalled();
			// The session stays whole: registered, holding the setting effects, its dispose callbacks and the model
			// clients untouched.
			expect(started.unregister).not.toHaveBeenCalled();
			expect(registry.get(MAIN_AGENT_ID)).toBe(ref);
			expect(effectsSettings()).not.toBe(started.previousEffects);
			expect(imageServiceDispose).not.toHaveBeenCalled();
			expect(titleTerminate).not.toHaveBeenCalled();
			// Nor does a refused close leave the process exit's teardown due.
			await runProcessExitTeardown();
			expect(started.lifecycleDispose).not.toHaveBeenCalled();

			lspDispose.mockRestore();
			await endSession();

			started.expectOwnDisposeRan();
			expect(started.unregister).toHaveBeenCalledTimes(1);
			expect(registry.get(MAIN_AGENT_ID)).toBeUndefined();
			expect(effectsSettings()).toBe(started.previousEffects);
			expect(imageServiceDispose).toHaveBeenCalledTimes(1);
			if (end === "dispose") expect(titleTerminate).toHaveBeenCalledTimes(1);
		});
	}

	it("runs the session's own dispose when a disposer registered during the end throws as it begins", async () => {
		const started = await start();
		const failure = new Error("late session disposer failed");
		// Registered after the end's own `beginDispose()`: the session's dispose runs it as it begins.
		vi.spyOn(started.lsp, "dispose").mockImplementation(async () => {
			started.session.addDisposer(() => {
				throw failure;
			});
		});

		await expect(started.session.dispose()).rejects.toBe(failure);

		started.expectOwnDisposeRan();
	});

	for (const faulty of [false, true]) {
		it(`seals and closes the transcript when a shutdown-time disposer ${faulty ? "throws" : "runs"}`, async () => {
			const failure = new Error("disposer registered at shutdown failed");
			let laterDisposerRuns = 0;
			const session: AgentSession = await kit.start({
				extensions: [
					pi => {
						pi.on("session_shutdown", () => {
							session.addDisposer(() => {
								if (faulty) throw failure;
							});
							session.addDisposer(() => {
								laterDisposerRuns++;
							});
						});
					},
				],
			});
			const seal = vi.spyOn(session.sessionManager, "seal");
			const close = vi.spyOn(session.sessionManager, "close");

			const error = await rejectionOf(closeSession(session));

			expect(error).toBe(faulty ? failure : undefined);
			expect(laterDisposerRuns).toBe(1);
			expect(seal).toHaveBeenCalled();
			expect(close).toHaveBeenCalledTimes(1);
		});
	}

	for (const overlap of [false, true]) {
		it(`runs a dispose callback once when two closes ${overlap ? "overlap" : "follow each other"}`, async () => {
			const started = await start();
			const imageServiceDispose = vi.spyOn(LiveImageUrlService.prototype, "dispose");
			if (overlap) {
				// Both closes wait in their first step until both are in it, so both reach the releases together.
				const bothEntered = Promise.withResolvers<void>();
				let entered = 0;
				vi.spyOn(started.lsp, "dispose").mockImplementation(async () => {
					if (++entered === 2) bothEntered.resolve();
					await bothEntered.promise;
				});
				await Promise.all([closeSession(started.session), closeSession(started.session)]);
			} else {
				await closeSession(started.session);
				await closeSession(started.session);
			}

			expect(imageServiceDispose).toHaveBeenCalledTimes(1);
			started.expectOwnDisposeRan();
		});
	}

	it("rejects a dispose with a ModelClientShutdownError for each failed shutdown of a model client", async () => {
		const started = await start();
		const failure = new Error("embedding client shutdown failed");
		// The session's own dispose terminates the embedding client first, and the process exit's teardown again.
		const terminate = vi.spyOn(mnemopiEmbedClient, "terminate").mockRejectedValue(failure);

		const error = await rejectionOf(started.session.dispose());

		expect(error).toBeInstanceOf(AggregateError);
		const { errors } = error as AggregateError;
		expect(errors).toHaveLength(2);
		expectModelClientShutdownError(errors[0], "embedding", failure);
		expectModelClientShutdownError(errors[1], "embedding", failure);
		expect(terminate).toHaveBeenCalledTimes(2);
		started.expectOwnDisposeRan();
	});

	it("rejects with a ModelClientShutdownError when only the session's own embedding shutdown fails", async () => {
		const started = await start();
		const failure = new Error("the first embedding shutdown failed");
		// The process exit's shutdown after it succeeds: that must not hide the first one's failure.
		vi.spyOn(mnemopiEmbedClient, "terminate").mockRejectedValueOnce(failure);

		const error = await rejectionOf(started.session.dispose());

		expectModelClientShutdownError(error, "embedding", failure);
		started.expectOwnDisposeRan();
	});

	it("seals and closes the transcript when the embedding shutdown fails with an unprintable value", async () => {
		const started = await start();
		const seal = vi.spyOn(started.session.sessionManager, "seal");
		const unprintable = {
			toString(): string {
				throw new Error("converting the failure to a string failed");
			},
		};
		vi.spyOn(mnemopiEmbedClient, "terminate").mockRejectedValueOnce(unprintable);

		const error = await rejectionOf(started.session.dispose());

		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ name: "ModelClientShutdownError", client: "embedding" });
		expect((error as Error).cause).toBe(unprintable);
		expect(seal).toHaveBeenCalled();
		started.expectOwnDisposeRan();
	});

	for (const printable of [true, false]) {
		const value = printable ? "an error" : "an unprintable value";
		it(`seals and closes the transcript when a parallel teardown step fails with ${value}`, async () => {
			const started = await start();
			const seal = vi.spyOn(started.session.sessionManager, "seal");
			const failure = printable
				? new Error("eval kernels failed to dispose")
				: {
						toString(): string {
							throw new Error("converting the failure to a string failed");
						},
					};
			vi.spyOn(EvalRunner.prototype, "disposeKernels").mockRejectedValueOnce(failure);

			// The session logs a failed parallel teardown step and goes on.
			expect(await rejectionOf(started.session.dispose())).toBeUndefined();
			expect(seal).toHaveBeenCalled();
			started.expectOwnDisposeRan();
		});
	}

	it("rejects the process exit's teardown after a close with every error, the lifecycle's first", async () => {
		const started = await start();
		await closeSession(started.session);
		const lifecycleFailure = new Error("agent lifecycle teardown failed");
		const clientFailure = new Error("embedding client shutdown failed");
		started.lifecycleDispose.mockRejectedValueOnce(lifecycleFailure);
		const terminate = vi.spyOn(mnemopiEmbedClient, "terminate").mockRejectedValueOnce(clientFailure);

		const error = await rejectionOf(runProcessExitTeardown());

		expect(error).toBeInstanceOf(AggregateError);
		const { errors, message } = error as AggregateError;
		expect(errors).toHaveLength(2);
		expect(errors[0]).toBe(lifecycleFailure);
		expectModelClientShutdownError(errors[1], "embedding", clientFailure);
		expect(message).toContain(lifecycleFailure.message);
		expect(message).toContain(clientFailure.message);
		expect(terminate).toHaveBeenCalledTimes(1);
	});

	it("rejects with every step's error when reading one's message throws", async () => {
		const started = await start();
		const stepFailure = new Error("LSP session dispose failed");
		Object.defineProperty(stepFailure, "message", {
			get() {
				throw new Error("reading the message failed");
			},
		});
		const disposeFailure = new Error("transcript close failed");
		vi.spyOn(started.lsp, "dispose").mockRejectedValue(stepFailure);
		started.close.mockRejectedValueOnce(disposeFailure);

		const error = await rejectionOf(started.session.dispose());

		expect(error instanceof AggregateError).toBe(true);
		const { errors, message } = error as AggregateError;
		expect(errors.length === 2 && errors[0] === stepFailure && errors[1] === disposeFailure).toBe(true);
		expect(message).toContain(disposeFailure.message);
		started.expectOwnDisposeRan();
	});
});

// A startup that fails cleans up what it made: the LSP session, and then the session's dispose and the agent's
// registration once the session exists, or else the registration, the job manager and the rest, and last the holds
// the startup took. Each cleanup step runs whatever the steps before it threw. The caller gets the startup error
// itself, carrying what the cleanup threw as its `cause`.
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
	 * `"model-change"` before (the transcript refuses the initial model entry, after the agent is registered),
	 * `"register"` before the agent is registered (the registry refuses the id, an AgentIdOwnedError).
	 * `lspFailure` makes the LSP session's first dispose throw; `claimFailure` makes the release of the transcript's
	 * write claim, a hold the startup took, throw. Returns what the start rejected with, whether the agent was
	 * registered when the startup failed, and what the cleanup did.
	 */
	const failStartup = async (
		failAt: "attach" | "model-change" | "register",
		lspFailure?: Error,
		claimFailure?: Error,
	) => {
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
		} else if (failAt === "model-change") {
			vi.spyOn(sessionManager, "appendModelChange").mockImplementation(() => {
				registeredAtFailure = registry.get(MAIN_AGENT_ID) !== undefined;
				throw startupFailure;
			});
		} else {
			vi.spyOn(registry, "register").mockImplementation(() => undefined as never);
		}
		if (lspFailure) vi.spyOn(LspSession.prototype, "dispose").mockRejectedValueOnce(lspFailure);
		if (claimFailure) {
			vi.spyOn(sessionManager, "claimForWriting").mockReturnValue(() => {
				throw claimFailure;
			});
		}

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
		expect(failed.startupFailure.cause).toBeUndefined();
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

	it("rejects with the startup error carrying the LSP session's dispose error as its cause", async () => {
		const lspFailure = new Error("LSP session dispose failed");
		const failed = await failStartup("model-change", lspFailure);

		expect(failed.error).toBe(failed.startupFailure);
		expect(failed.startupFailure.cause).toBe(lspFailure);
	});

	it("rejects past the session's creation with the startup error carrying the cleanup's error", async () => {
		const lspFailure = new Error("LSP session dispose failed");
		const failed = await failStartup("attach", lspFailure);

		expect(failed.error).toBeInstanceOf(Error);
		expect((failed.error as Error).message).toContain("was replaced during session initialization");
		expect((failed.error as Error).cause).toBe(lspFailure);
		expect(failed.close).toHaveBeenCalledTimes(1);
	});

	it("keeps an AgentIdOwnedError the registry refusal threw, carrying the cleanup error as its cause", async () => {
		const lspFailure = new Error("LSP session dispose failed");
		const failed = await failStartup("register", lspFailure);

		expect(failed.error).toBeInstanceOf(AgentIdOwnedError);
		expect((failed.error as Error).cause).toBe(lspFailure);
		expect(failed.jobsDispose).toHaveBeenCalled();
	});

	it("rejects with the startup error, not a SuppressedError, when a hold's release throws", async () => {
		const claimFailure = new Error("write claim release failed");
		const failed = await failStartup("model-change", undefined, claimFailure);

		expect(failed.error).toBe(failed.startupFailure);
		expect(failed.startupFailure.cause).toBe(claimFailure);
	});

	it("rejects with the startup error when reading the cleanup error's message throws", async () => {
		const lspFailure = new Error("LSP session dispose failed");
		Object.defineProperty(lspFailure, "message", {
			get() {
				throw new Error("reading the message failed");
			},
		});
		const failed = await failStartup("model-change", lspFailure);

		expect(failed.error === failed.startupFailure).toBe(true);
		expect(failed.startupFailure.cause === lspFailure).toBe(true);
	});
});

// A model registry and auth storage that `createAgentSession` makes (the caller gave neither) belong to the session:
// each is released once, by a startup that fails from the moment it exists, or else by the session's end, the storage
// once the end is done. Each `discoverAuthStorage` call opens a storage of its own, so no other session shares it. A
// caller's registry and storage stay open.
describe("createAgentSession release of the model registry and auth storage it makes", () => {
	const kit = new LeanSessionKit("pi-sdk-owned-auth-");
	const MADE_HERE = { modelRegistry: undefined, authStorage: undefined };

	afterEach(async () => {
		vi.restoreAllMocks();
		await kit.disposeSessions();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/** Counts the disposals of every model registry and the closes of every auth storage from here on. */
	const watchReleases = () => {
		const registryDispose = vi.spyOn(ModelRegistry.prototype, "dispose");
		const authClose = vi.spyOn(AuthStorage.prototype, "close");
		return () => ({ registry: registryDispose.mock.calls.length, auth: authClose.mock.calls.length });
	};

	for (const madeHere of [true, false]) {
		it(`${madeHere ? "releases what it made" : "leaves the caller's open"} after an early failure`, async () => {
			const sessionManager = SessionManager.inMemory(kit.dir.path());
			const failure = new Error("the store refused to load the transcript's scope");
			vi.spyOn(sessionManager, "loadSessionScope").mockRejectedValueOnce(failure);
			const releases = watchReleases();

			const error = await rejectionOf(kit.create({ sessionManager, ...(madeHere ? MADE_HERE : {}) }));

			expect(error).toBe(failure);
			expect(releases()).toEqual(madeHere ? { registry: 1, auth: 1 } : { registry: 0, auth: 0 });
		});
	}

	it("releases what it made once after a failure before the session exists", async () => {
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const failure = new Error("startup failed");
		vi.spyOn(sessionManager, "appendModelChange").mockImplementation(() => {
			throw failure;
		});
		const releases = watchReleases();

		expect(await rejectionOf(kit.create({ sessionManager, ...MADE_HERE }))).toBe(failure);

		expect(releases()).toEqual({ registry: 1, auth: 1 });
	});

	it("releases what it made once after a failure past the session's creation", async () => {
		vi.spyOn(AgentRegistry.global(), "attachSession").mockReturnValue(false);
		const releases = watchReleases();

		const error = await rejectionOf(kit.create({ ...MADE_HERE }));

		expect((error as Error).message).toContain("was replaced during session initialization");
		expect(releases()).toEqual({ registry: 1, auth: 1 });
	});

	it("releases what it made once at the session's end, however many ends come", async () => {
		const releases = watchReleases();
		const session = await kit.start({ ...MADE_HERE });
		expect(releases()).toEqual({ registry: 0, auth: 0 });

		await session.dispose();
		await session.dispose();

		expect(releases()).toEqual({ registry: 1, auth: 1 });
	});
});
