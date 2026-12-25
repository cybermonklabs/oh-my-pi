/**
 * A history-guard failure of work a subagent run stopped awaiting (a prompt that cancellation raced, a startup step,
 * a session creation the launch abandoned, a cleanup that outlived its deadline) can settle after the run's result
 * went out. The run has then ended as its owner: the failure goes to the process's sink for orphaned guard failures,
 * once, however many routes reach it. Before the result goes out, the result carries it, and the failure counts as
 * reported, so the guard's ledger does not report it again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import type { ExtensionActions, LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
	type PromptOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	deliverHistoryFailure,
	type HistoryGuardFailure,
	HistoryGuardRevokedError,
	isHistoryFailureReported,
	SessionHistoryNotLoadedError,
	setOrphanedHistoryFailureSink,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { HISTORY_FAILURE_KINDS } from "../helpers/history-failure";
import { PROBE_TEST_TIMEOUT_MS, runProbe } from "../helpers/probe";
import { createSessionDefaults } from "../helpers/session-defaults";

const baseAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

const GUARD_FAILURES = [
	["a fence met outside its counted guard", SessionHistoryNotLoadedError],
	["an ended history guard", HistoryGuardRevokedError],
] as const;

/** A subagent session fake; `overrides` replace its members, and `emit` reaches its subscribers. */
function mockSession(overrides: (emit: (event: AgentSessionEvent) => void) => Record<string, unknown> = () => ({})) {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const emit = (event: AgentSessionEvent) => {
		// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
		for (const listener of [...listeners]) listener(event);
	};
	return {
		...createSessionDefaults(),
		state: { messages: [] },
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async () => true,
		getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
		settleAsyncWork: async () => {},
		...overrides(emit),
	} as unknown as AgentSession;
}

/** A turn that ends on a successful terminal `yield`. */
function emitYield(emit: (event: AgentSessionEvent) => void): void {
	emit({
		type: "tool_execution_end",
		toolCallId: "tool-yield",
		toolName: "yield",
		result: { content: [], details: { status: "success", data: "done" } },
		isError: false,
	} as AgentSessionEvent);
}

function sessionResult(session: AgentSession): CreateAgentSessionResult {
	return {
		session,
		extensionsResult: {} as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	};
}

function baseOptions(id: string) {
	return {
		cwd: "/tmp",
		agent: baseAgent,
		task: "do the work",
		index: 0,
		id,
		keepAlive: false,
		settings: Settings.isolated(),
		modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
		enableLsp: false,
	};
}

/** Runs `body` with the process's orphaned-failure sink collecting what reaches it. */
async function withSink(body: (sunk: HistoryGuardFailure[]) => Promise<void>): Promise<void> {
	const sunk: HistoryGuardFailure[] = [];
	const restore = setOrphanedHistoryFailureSink((_work, error) => {
		sunk.push(error);
	});
	try {
		await body(sunk);
	} finally {
		restore();
	}
}

/** Lets the microtasks queued so far run: the observers of a promise that just settled. */
function settleObservers(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

describe("runSubprocess guard failures that settle after the result went out", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// If this regresses, a prompt that cancellation raced rejects after the cancelled result went out, and only the
	// unread terminal error of the finished run changes: nothing reports the failure.
	it.each(
		(["before the run waits on it", "while the run waits on it"] as const).flatMap(abort =>
			GUARD_FAILURES.map(([name, Failure]) => ({ abort, name, Failure })),
		),
	)("reports $name from a prompt the cancellation abandoned $abort", async ({ abort, Failure }) => {
		await withSink(async sunk => {
			const failure = new Failure("persist the abandoned turn");
			const controller = new AbortController();
			const prompted = Promise.withResolvers<void>();
			const turn = Promise.withResolvers<boolean>();
			const session = mockSession(() => ({
				prompt: () => {
					if (abort === "before the run waits on it") controller.abort();
					prompted.resolve();
					return turn.promise;
				},
			}));
			vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
			const run = runSubprocess({ ...baseOptions(`late-prompt-${Failure.name}`), signal: controller.signal });
			await prompted.promise;
			controller.abort();
			const result = await run;
			expect(result.aborted).toBe(true);

			turn.reject(failure);
			await settleObservers();
			expect(sunk).toEqual([failure]);
		});
	});

	// If this regresses, a startup step the cancellation raced rejects after the result went out, and no observer of
	// it is left: the failure is lost.
	it.each(GUARD_FAILURES)("reports %s from a startup step the cancellation abandoned", async (_name, Failure) => {
		await withSink(async sunk => {
			const failure = new Failure("strip the parent's tools");
			const controller = new AbortController();
			const stripping = Promise.withResolvers<void>();
			const step = Promise.withResolvers<void>();
			// The todo tool is the parent's: the build strips it, and the cancellation lands while it does.
			const session = mockSession(() => ({
				getEnabledToolNames: () => ["read", "yield", "todo"],
				setActiveToolsByName: () => {
					stripping.resolve();
					return step.promise;
				},
			}));
			vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
			const run = runSubprocess({ ...baseOptions(`late-startup-${Failure.name}`), signal: controller.signal });
			await stripping.promise;
			controller.abort();
			const result = await run;
			expect(result.aborted).toBe(true);

			step.reject(failure);
			await settleObservers();
			expect(sunk).toEqual([failure]);
		});
	});

	// If this regresses, a session creation the cancellation abandoned before startup waited on it rejects into an
	// empty catch: nothing reports the failure.
	it.each(GUARD_FAILURES)("reports %s from an abandoned session creation", async (_name, Failure) => {
		await withSink(async sunk => {
			const failure = new Failure("read the session's startup history");
			const controller = new AbortController();
			const creation = Promise.withResolvers<CreateAgentSessionResult>();
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(() => {
				controller.abort();
				return creation.promise;
			});
			const result = await runSubprocess({
				...baseOptions(`late-creation-${Failure.name}`),
				signal: controller.signal,
			});
			expect(result.aborted).toBe(true);

			creation.reject(failure);
			await settleObservers();
			expect(sunk).toEqual([failure]);
		});
	});

	// If this regresses, the disposal of a session whose creation finished after the abandon reports its failure only
	// as a subagent event notice, which no listener reads once the run's result went out.
	it.each(GUARD_FAILURES)("reports %s from disposing a session created after the abandon", async (_name, Failure) => {
		await withSink(async sunk => {
			const failure = new Failure("dispose the late session");
			const controller = new AbortController();
			const creation = Promise.withResolvers<CreateAgentSessionResult>();
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(() => {
				controller.abort();
				return creation.promise;
			});
			const result = await runSubprocess({
				...baseOptions(`late-dispose-${Failure.name}`),
				signal: controller.signal,
			});
			expect(result.aborted).toBe(true);

			creation.resolve(
				sessionResult(
					mockSession(() => ({
						dispose: async () => {
							throw failure;
						},
					})),
				),
			);
			await settleObservers();
			expect(sunk).toEqual([failure]);
		});
	});

	// If this regresses, a late failure of the abandoned prompt that a route already delivered goes to the sink as well:
	// two reports of one failure.
	it.each(GUARD_FAILURES)(
		"does not report %s again from a prompt the cancellation abandoned once a route delivered it",
		async (_name, Failure) => {
			await withSink(async sunk => {
				const failure = new Failure("persist the abandoned turn");
				const controller = new AbortController();
				const prompted = Promise.withResolvers<void>();
				const turn = Promise.withResolvers<boolean>();
				const session = mockSession(() => ({
					prompt: () => {
						prompted.resolve();
						return turn.promise;
					},
				}));
				vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
				const run = runSubprocess({
					...baseOptions(`late-delivered-prompt-${Failure.name}`),
					signal: controller.signal,
				});
				await prompted.promise;
				controller.abort();
				expect((await run).aborted).toBe(true);

				expect(deliverHistoryFailure(failure, () => true)).toBe(true);
				turn.reject(failure);
				await settleObservers();
				expect(sunk).toEqual([]);
			});
		},
	);

	// If this regresses, a late disposal failure that a route already delivered goes to the sink as well: two reports of
	// one failure.
	it.each(GUARD_FAILURES)(
		"does not report %s again from disposing a late session once a route delivered it",
		async (_name, Failure) => {
			await withSink(async sunk => {
				const failure = new Failure("dispose the late session");
				const controller = new AbortController();
				const creation = Promise.withResolvers<CreateAgentSessionResult>();
				vi.spyOn(sdkModule, "createAgentSession").mockImplementation(() => {
					controller.abort();
					return creation.promise;
				});
				const result = await runSubprocess({
					...baseOptions(`late-delivered-dispose-${Failure.name}`),
					signal: controller.signal,
				});
				expect(result.aborted).toBe(true);

				expect(deliverHistoryFailure(failure, () => true)).toBe(true);
				creation.resolve(
					sessionResult(
						mockSession(() => ({
							dispose: async () => {
								throw failure;
							},
						})),
					),
				);
				await settleObservers();
				expect(sunk).toEqual([]);
			});
		},
	);

	// If this regresses, a prepared fork's deferred session shutdown that meets a guard failure is reported by the
	// deferred cleanup and again by the fork's removal, which waits on the same shutdown.
	it.each(GUARD_FAILURES)("reports %s from a failed fork's deferred shutdown once", async (_name, Failure) => {
		await withSink(async sunk => {
			const failure = new Failure("dispose the failed fork");
			const tempDir = TempDir.createSync("@pi-late-fork-");
			try {
				const controller = new AbortController();
				const shutdown = Promise.withResolvers<void>();
				vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(SessionManager.inMemory("/tmp"));
				const session = mockSession(() => ({
					getEnabledToolNames: () => ["read", "yield", "todo"],
					setActiveToolsByName: async () => {
						controller.abort();
					},
					dispose: () => shutdown.promise,
				}));
				vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
				let lateCleanups: Promise<void> | undefined;
				const result = await runSubprocess({
					...baseOptions(`late-fork-${Failure.name}`),
					artifactsDir: tempDir.path(),
					preparedSession: { fork: { sourceFile: tempDir.join("host.jsonl") }, promptSuffix: () => "Consult." },
					signal: controller.signal,
					cleanupGraceMs: 0,
					onCleanupDeferred: completion => {
						lateCleanups = completion;
					},
				});
				expect(result.aborted).toBe(true);

				shutdown.reject(failure);
				await lateCleanups;
				await settleObservers();
				expect(sunk).toEqual([failure]);
			} finally {
				tempDir[Symbol.dispose]();
			}
		});
	});

	// If this regresses, an extension's send that meets a guard failure after the run's result went out changes only
	// the unread terminal error of the finished run: nothing reports the failure.
	it.each(GUARD_FAILURES)(
		"reports %s from an extension's send that fails after the result",
		async (_name, Failure) => {
			await withSink(async sunk => {
				const failure = new Failure("deliver the extension message");
				const controller = new AbortController();
				const send = Promise.withResolvers<void>();
				let actions: ExtensionActions | undefined;
				const session = mockSession(emit => ({
					getAgentId: () => undefined,
					discoverStartupSkillPaths: async () => {},
					emitNotice: (level: "info" | "warning" | "error", message: string, source?: string) =>
						emit({ type: "notice", level, message, source }),
					extensionRunner: {
						sends: new ExtensionSendQueue(),
						initialize: (installed: ExtensionActions) => {
							actions = installed;
						},
						onError: () => {},
						emit: async () => undefined,
					},
					sendUserMessage: () => send.promise,
					// The turn's extension sends a message it does not wait for, and the run is cancelled.
					prompt: async () => {
						void actions?.sendUserMessage("extension input");
						controller.abort();
						return true;
					},
				}));
				vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
				const result = await runSubprocess({
					...baseOptions(`late-send-${Failure.name}`),
					signal: controller.signal,
				});
				expect(result.aborted).toBe(true);

				send.reject(failure);
				await settleObservers();
				expect(sunk).toEqual([failure]);
			});
		},
	);
});

describe("runSubprocess guard failures its result carries", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// If this regresses, the guard's ledger finds the failure unreported at the session's end and reports it a second
	// time, beside the failed result that already carries it.
	it.each(GUARD_FAILURES)("marks %s from the session's disposal as reported", async (_name, Failure) => {
		await withSink(async sunk => {
			const failure = new Failure("dispose the finished task");
			const session = mockSession(emit => ({
				prompt: async () => {
					emitYield(emit);
					return true;
				},
				dispose: async () => {
					throw failure;
				},
			}));
			vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
			const result = await runSubprocess(baseOptions(`carried-dispose-${Failure.name}`));
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain(failure.message);
			expect(isHistoryFailureReported(failure)).toBe(true);
			expect(sunk).toEqual([]);
		});
	});

	// If this regresses, a background run whose job was cancelled marks the failure its result carries as delivered,
	// though the cancelled job only stores that result and no one reads it.
	it.each(GUARD_FAILURES)(
		"reports %s a cancelled detached run's result carries to the sink once",
		async (_name, Failure) => {
			await withSink(async sunk => {
				const failure = new Failure("dispose the cancelled task");
				const cancel = new AbortController();
				const session = mockSession(() => ({
					prompt: async () => {
						cancel.abort(new Error("the job was cancelled"));
						return true;
					},
					dispose: async () => {
						throw failure;
					},
				}));
				vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
				const result = await runSubprocess({
					...baseOptions(`cancelled-detached-${Failure.name}`),
					detached: true,
					signal: cancel.signal,
				});
				expect(result.error).toContain(failure.message);
				expect(sunk).toEqual([failure]);
			});
		},
	);

	// If this regresses, a speculative run its task call discarded marks the failure its result carries as delivered,
	// though no one reads that result, also when the run returned before the call discarded it.
	it.each(GUARD_FAILURES)(
		"reports %s a speculative run's result carries to the sink once its call discards it",
		async (_name, Failure) => {
			await withSink(async sunk => {
				const failure = new Failure("dispose the discarded task");
				const taken = Promise.withResolvers<boolean>();
				const session = mockSession(() => ({
					prompt: async () => true,
					dispose: async () => {
						throw failure;
					},
				}));
				vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
				const result = await runSubprocess({
					...baseOptions(`discarded-speculative-${Failure.name}`),
					resultTaken: taken.promise,
				});
				expect(result.error).toContain(failure.message);
				expect(sunk).toEqual([]);
				taken.resolve(false);
				await Bun.sleep(0);
				expect(sunk).toEqual([failure]);
			});
		},
	);

	// If this regresses, a speculative run whose adoption answer is lost with the worker link leaves the failure its
	// result carries waiting for an answer that never comes, and the dropped rejection is unhandled. The run is a probe
	// process's: the runner would fail on that rejection first.
	it.each(HISTORY_FAILURE_KINDS)(
		"reports a %s a speculative run carries when its adoption answer rejects",
		async kind => {
			expect(await runProbe("taken-answer-rejection-probe.ts", "first", kind)).toEqual({
				carried: true,
				sunk: [true],
				unhandled: [],
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);

	// If this regresses, a failure thrown by the run's setup fails the result but stays unreported for the ledger.
	it.each(GUARD_FAILURES)("marks %s from the run's setup as reported", async (_name, Failure) => {
		await withSink(async sunk => {
			const failure = new Failure("autoload the task skill");
			const tempDir = TempDir.createSync("@pi-carried-setup-");
			try {
				const filePath = tempDir.join("SKILL.md");
				await Bun.write(filePath, "Review the supplied code.");
				const skill = {
					name: "review",
					description: "Review",
					filePath,
					baseDir: tempDir.path(),
					source: "project" as const,
				};
				const session = mockSession(() => ({
					skills: [skill],
					sendCustomMessage: async () => {
						throw failure;
					},
				}));
				vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
				const result = await runSubprocess({
					...baseOptions(`carried-setup-${Failure.name}`),
					autoloadSkills: [skill],
				});
				expect(result.exitCode).toBe(1);
				expect(result.error).toContain(failure.message);
				expect(isHistoryFailureReported(failure)).toBe(true);
				expect(sunk).toEqual([]);
			} finally {
				tempDir[Symbol.dispose]();
			}
		});
	});

	// If this regresses, a failure thrown by the drive's own waits fails the result but stays unreported for the ledger.
	it.each(GUARD_FAILURES)("marks %s from the drive's wait for idle as reported", async (_name, Failure) => {
		await withSink(async sunk => {
			const failure = new Failure("settle the dropped prompt");
			const session = mockSession(() => ({
				prompt: async (_text: string, options?: PromptOptions) => {
					if (options?.throwOnDrop) throw new PromptDroppedError();
					return true;
				},
				waitForIdle: async () => {
					throw failure;
				},
			}));
			vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
			const result = await runSubprocess(baseOptions(`carried-idle-${Failure.name}`));
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain(failure.message);
			expect(isHistoryFailureReported(failure)).toBe(true);
			expect(sunk).toEqual([]);
		});
	});

	// If this regresses, the disposal of a prepared fork's session that its launch never took over logs its history
	// failure as a warning, and the failed result names only the setup error.
	it.each(GUARD_FAILURES)("reports %s from disposing an incomplete fork's session once", async (_name, Failure) => {
		await withSink(async sunk => {
			const failure = new Failure("dispose the incomplete fork");
			const tempDir = TempDir.createSync("@pi-incomplete-fork-");
			try {
				const manager = SessionManager.inMemory("/tmp");
				// The launch's own step on the new session fails before the run takes the session over.
				vi.spyOn(manager, "setTaskSiblingCandidate").mockImplementation(() => {
					throw new Error("the fork's sibling candidate could not be stored");
				});
				vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(manager);
				const session = mockSession(() => ({
					dispose: async () => {
						throw failure;
					},
				}));
				vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(sessionResult(session));
				const result = await runSubprocess({
					...baseOptions(`incomplete-fork-${Failure.name}`),
					artifactsDir: tempDir.path(),
					preparedSession: { fork: { sourceFile: tempDir.join("host.jsonl") }, promptSuffix: () => "Consult." },
					parentPromptCacheKey: "parent-key",
				});
				expect(result.exitCode).toBe(1);
				expect(result.error).toContain(failure.message);
				expect(isHistoryFailureReported(failure)).toBe(true);
				expect(sunk).toEqual([]);
			} finally {
				tempDir[Symbol.dispose]();
			}
		});
	});
});

describe("runSubagentFollowUpTurn terminal errors that are not guard failures", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// If this regresses, the stop for repeated invalid `yield` calls counts as a failure of the turn: the yield it
	// recorded first no longer comes back as the turn's completed, accepted result.
	it("keeps a recorded yield's result when invalid yields stop the turn", async () => {
		const id = "invalid-yield-stop";
		const session = mockSession(emit => ({
			// Owner work still pending parks the yield instead of ending the turn, so the invalid yields that follow
			// still count.
			hasPendingAsyncWork: () => true,
			setWorkPoolYieldItems: async () => {},
			prompt: async () => {
				emitYield(emit);
				for (let call = 0; call < 6; call++) {
					emit({
						type: "tool_execution_end",
						toolCallId: `tool-invalid-yield-${call}`,
						toolName: "yield",
						result: { content: [{ type: "text", text: "The result does not match the schema." }] },
						isError: true,
					} as AgentSessionEvent);
				}
				return true;
			},
		}));
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "idle", session });
		const result = await runSubagentFollowUpTurn({
			id,
			agent: baseAgent,
			message: "go on with the work",
			storeMaskCwd: "/tmp",
		});
		expect(result.exitCode).toBe(0);
		expect(result.aborted).toBe(false);
		expect(AgentRegistry.global().get(id)?.lifecycle?.acceptedAt).toBeDefined();
	});
});

describe("runSubagentFollowUpTurn guard failures its result carries", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// If this regresses, a follow-up turn whose result is a background job's outcome (a vibe worker's turn, a
	// relaunched subagent's) counts the guard failure that result carries as delivered once the turn returns, though
	// the job manager has not delivered the outcome yet and may never: the failure then reaches no sink.
	it.each(
		GUARD_FAILURES.flatMap(
			([name, Failure]) =>
				[
					[name, "is not taken", Failure, false],
					[name, "is taken", Failure, true],
				] as const,
		),
	)(
		"settles %s a follow-up turn's result carries once the answer says the result %s",
		async (_name, _answer, Failure, taken) => {
			await withSink(async sunk => {
				const id = `follow-up-${taken ? "taken" : "untaken"}-${Failure.name}`;
				const failure = new Failure("prompt the follow-up turn");
				const session = mockSession(() => ({
					setWorkPoolYieldItems: async () => {},
					prompt: async () => {
						throw failure;
					},
				}));
				AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "idle", session });
				const answer = Promise.withResolvers<boolean>();
				const result = await runSubagentFollowUpTurn({
					id,
					agent: baseAgent,
					message: "go on with the work",
					storeMaskCwd: "/tmp",
					resultTaken: answer.promise,
				});
				expect(result.error).toContain(failure.message);
				await settleObservers();
				expect({ sunk: [...sunk], reported: isHistoryFailureReported(failure) }).toEqual({
					sunk: [],
					reported: false,
				});
				answer.resolve(taken);
				await settleObservers();
				expect({ sunk, reported: isHistoryFailureReported(failure) }).toEqual({
					sunk: taken ? [] : [failure],
					reported: true,
				});
			});
		},
	);

	// If this regresses, a follow-up turn whose answer is lost with the worker link leaves the failure its result
	// carries waiting for an answer that never comes, and the dropped rejection is unhandled. The turn is a probe
	// process's: the runner would fail on that rejection first.
	it.each(HISTORY_FAILURE_KINDS)(
		"reports a %s a follow-up turn carries when its answer rejects",
		async kind => {
			expect(await runProbe("taken-answer-rejection-probe.ts", "follow-up", kind)).toEqual({
				carried: true,
				sunk: [true],
				unhandled: [],
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);
});

describe("runSubprocess cleanup deferred past its deadline", () => {
	// If this regresses, an ordinary error of a disposal deferred past the deadline rejects a promise nothing handles
	// until the run collects its late cleanups, and the CLI exits on the unhandled rejection. The run is a probe
	// process's: the runner would fail on that rejection first.
	it(
		"keeps an ordinary late disposal error quiet",
		async () => {
			expect(await runProbe("late-disposal-error-probe.ts")).toEqual({ exitCode: 0, unhandled: [] });
		},
		PROBE_TEST_TIMEOUT_MS,
	);
});
