/**
 * Contract: a history-guard failure counts as reported only once its route delivered it, and none is lost:
 * - a guard failure extension code lets escape into a core catch (an event handler, a tool) is recorded again;
 * - the extension view answers itself for a member, a clone or an assigned callback, and hides the ledger's members;
 * - a plugin's `newSession` setup reads the new session through the view, a built-in's through the manager itself;
 * - a failure a result carries waits for the result's delivery, also through the owner's close;
 * - an RPC writer that failed, or fails during the write, delivers nothing, and the earlier sink takes the failure;
 * - a Hindsight auto-retain whose turn count fails neither rejects nor loses its fence.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import type { Writable } from "node:stream";
import { Type } from "@oh-my-pi/omptype/typebox";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { RegisteredToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import * as memoryTranscript from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { registerRpcHistoryFailureSink } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcOutputWriter } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-output";
import { RpcSessionEventForwarder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-events";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	awaitHistoryFailureDelivery,
	type HistoryGuardFailure,
	isHistoryFailureReported,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { type HistoryGuard, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS as KINDS,
	type HistoryFailureKind,
	meetHistoryFailure as meet,
	type OpenedFromCut,
	openFromCut,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

let dir: TempDir;
let file: string;
let authStorage: AuthStorage;

beforeAll(async () => {
	dir = TempDir.createSync("@omp-history-failure-routes-");
	file = await writeSessionReadFromItsCut(dir.path());
	authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
});

afterAll(() => {
	authStorage.close();
	dir.remove();
});

/** Reads through `manager` as `kind` asks: the fence of a read past the cut, or a read on `ended`, an ended guard. */
async function readPast(kind: HistoryFailureKind, manager: SessionManager, ended: HistoryGuard): Promise<void> {
	if (kind === "fence") manager.getEntries();
	else await manager.withHistory(() => ended.assertOpen("read a plugin's saved manager"));
}

/** A runner over `opened`'s manager whose one plugin registers `factory`. */
async function pluginRunner(opened: OpenedFromCut, factory: ExtensionFactory): Promise<ExtensionRunner> {
	const runtime = new ExtensionRuntime();
	const plugin = await loadExtensionFromFactory(factory, dir.path(), new EventBus(), runtime, "<inline-0>");
	return new ExtensionRunner([plugin], runtime, dir.path(), opened.manager, new ModelRegistry(authStorage));
}

describe("a guard failure extension code lets escape into a core catch", () => {
	// If this regresses, a plugin event handler that does not catch a fence or an ended guard loses it: the view released
	// it, and the runner's catch only reports an extension error that ACP and subagents never show.
	it.each(KINDS)("is recorded again from an event handler and reported at the turn's end: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, pi => {
				pi.on("agent_start", async (_event, ctx) => {
					await readPast(kind, ctx.sessionManager as SessionManager, opened.endedGuard);
				});
			});
			await runner.emit({ type: "agent_start" });
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.anything() },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a plugin tool's uncaught guard failure becomes a tool result only the model reads.
	it.each(KINDS)("is recorded again from a tool and reported at the turn's end: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, pi => {
				pi.registerTool({
					name: "reads_past",
					label: "reads_past",
					description: "Reads the whole transcript",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, _onUpdate, ctx) => {
						await readPast(kind, ctx.sessionManager as SessionManager, opened.endedGuard);
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				});
			});
			const tool = new RegisteredToolAdapter(runner.getRegisteredTool("reads_past")!, runner);
			const thrown = await tool.execute("call", {}).then(
				() => new Error("the tool did not throw"),
				(error: unknown) => error as HistoryGuardFailure,
			);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([{ work: expect.stringContaining("an extension did not catch"), error: thrown }]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a plugin's managed timer whose callback does not catch a guard failure loses it: the timer's
	// catch only reports an extension error.
	it.each(KINDS)("is recorded again from a managed timer and reported at the turn's end: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		const fired = Promise.withResolvers<void>();
		try {
			const runner = await pluginRunner(opened, pi => {
				pi.on("agent_start", (_event, ctx) => {
					ctx.setTimeout(() => {
						fired.resolve();
						return readPast(kind, ctx.sessionManager as SessionManager, opened.endedGuard);
					}, 0);
				});
			});
			await runner.emit({ type: "agent_start" });
			await fired.promise;
			await Bun.sleep(10);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.anything() },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	/** A runner whose plugin saves its handler's session manager and presents every block through `present`. */
	async function presenterRunner(
		opened: OpenedFromCut,
		present: (sessionManager: SessionManager) => unknown,
	): Promise<ExtensionRunner> {
		const runtime = new ExtensionRuntime();
		let saved: SessionManager | undefined;
		const plugin = await loadExtensionFromFactory(
			pi => {
				pi.on("agent_start", (_event, ctx) => {
					saved = ctx.sessionManager as SessionManager;
				});
				pi.registerTranscriptPresenter(() => present(saved!) as never);
			},
			dir.path(),
			new EventBus(),
			runtime,
			"<inline-0>",
		);
		const runner = new ExtensionRunner(
			[plugin],
			runtime,
			dir.path(),
			opened.manager,
			new ModelRegistry(authStorage),
			undefined,
			Settings.isolated({ "extensionRenderers.transcriptPresenters": true }),
		);
		await runner.emit({ type: "agent_start" });
		return runner;
	}

	// If this regresses, an async transcript presenter's uncaught guard failure is swallowed with its rejection.
	it.each(KINDS)("is recorded again from an async transcript presenter's rejection: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await presenterRunner(opened, manager => readPast(kind, manager, opened.endedGuard));
			for (const present of runner.getTranscriptPresenters()) expect(present({} as never)).toBe("full");
			await Bun.sleep(10);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.anything() },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a transcript presenter's thrown fence only reaches an extension error.
	it("is recorded again from a transcript presenter's throw", async () => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await presenterRunner(opened, manager => manager.getEntries());
			for (const present of runner.getTranscriptPresenters()) expect(present({} as never)).toBe("full");
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.anything() },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});
});

describe("the extension view", () => {
	// If this regresses, a callback a plugin assigns through the view, which core calls on the manager itself, hands the
	// plugin the raw manager.
	it("answers itself to a function assigned through it, called on it or by core on the manager", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const view = opened.manager.extensionView() as SessionManager & { chain?: () => unknown };
			view.chain = function (this: unknown) {
				return this;
			};
			expect(view.chain()).toBe(view);
			const seen: unknown[] = [];
			view.onEntryAppended = function (this: unknown) {
				seen.push(this);
			};
			opened.manager.onEntryAppended?.call(opened.manager, opened.manager.getLoadedBranch().at(-1)!);
			expect(seen).toEqual([view]);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a plugin flushes or empties the session's ledger, builds fences it records, or keeps a clone's
	// raw manager.
	it("hides the ledger's members and answers a clone as the clone's view", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const view = opened.manager.extensionView();
			for (const member of [
				"flushHistoryFailures",
				"reportUndeliveredHistoryFailures",
				"heldHistoryNotLoaded",
				"recordExtensionHistoryFailure",
			]) {
				expect(Reflect.get(view, member)).toBeUndefined();
				expect(member in view).toBe(false);
			}
			const clone = view.cloneCurrentSession({ persist: false });
			expect(clone).not.toBe(view);
			expect(clone.extensionView()).toBe(clone);
			await clone.close();
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a plugin command's `newSession` setup keeps the manager itself, so a fence its own catch answers
	// after a later switch to a partial session is reported; or a built-in's setup reads through the view.
	it.each(KINDS)("is what a plugin's newSession setup receives; a built-in's receives the manager: %s", async kind => {
		const manager = SessionManager.create(
			dir.path(),
			path.join(dir.path(), "setup-sessions"),
			new FileSessionStorage(),
			{
				suppressBreadcrumb: true,
			},
		);
		const runtime = new ExtensionRuntime();
		const saved = new Map<string, SessionManager>();
		const factory =
			(name: string): ExtensionFactory =>
			pi => {
				pi.registerCommand(`${name}-new`, {
					handler: async (_args, ctx) => {
						await ctx.newSession({
							setup: async sessionManager => {
								saved.set(name, sessionManager);
							},
						});
					},
				});
			};
		const builtIn = await loadExtensionFromFactory(
			factory("builtin"),
			dir.path(),
			new EventBus(),
			runtime,
			"<inline-0>",
		);
		builtIn.builtIn = true;
		const plugin = await loadExtensionFromFactory(
			factory("plugin"),
			dir.path(),
			new EventBus(),
			runtime,
			"<inline-1>",
		);
		const runner = new ExtensionRunner(
			[builtIn, plugin],
			runtime,
			dir.path(),
			manager,
			new ModelRegistry(authStorage),
		);
		runner.initialize(
			{} as never,
			{ getModel: () => undefined } as never,
			{
				newSession: async (options?: { setup?: (sessionManager: SessionManager) => Promise<void> }) => {
					await options?.setup?.(manager);
					return { cancelled: false };
				},
			} as never,
		);
		const sink = captureHistoryFailureSink();
		try {
			for (const name of ["builtin", "plugin"]) {
				const command = runner.getCommand(`${name}-new`)!;
				await command.handler("", runner.createCommandContext(command));
			}
			await manager.setSessionFile(file);
			expect(manager.isHistoryLoaded()).toBe(false);
			let ended: HistoryGuard | undefined;
			await manager.withHistory(guard => {
				ended = guard;
			});
			const caught = new Map<string, unknown>();
			for (const name of ["builtin", "plugin"]) {
				await readPast(kind, saved.get(name)!, ended!).catch((error: unknown) => caught.set(name, error));
			}
			manager.flushHistoryFailures();
			expect(saved.get("plugin")).toBe(manager.extensionView());
			expect(saved.get("builtin")).toBe(manager);
			expect(caught.size).toBe(2);
			expect(sink.reports.map(report => report.error)).toEqual([caught.get("builtin") as HistoryGuardFailure]);
		} finally {
			sink.restore();
			await manager.close();
		}
	});
});

describe("a failure a result carries on its way to its owner", () => {
	// If this regresses, the owner's close reports the failure before the result settles, and the result reports it
	// again: every failed one-shot subagent shows its failure twice.
	it.each(KINDS)("is reported by neither the close nor the settle that delivers it: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const error = meet(kind, opened);
			const settle = awaitHistoryFailureDelivery(error, "Subagent turn");
			await opened.manager.close();
			expect(sink.reports).toEqual([]);
			settle(true);
			expect(isHistoryFailureReported(error)).toBe(true);
			expect(sink.reports).toEqual([]);
		} finally {
			sink.restore();
		}
	});

	// If this regresses, a result nobody received takes its failure with it.
	it.each(KINDS)("is reported once when the result reaches no one: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const error = meet(kind, opened);
			const settle = awaitHistoryFailureDelivery(error, "Subagent turn");
			await opened.manager.close();
			settle(false);
			settle(false);
			expect(sink.reports).toEqual([{ work: "Subagent turn", error }]);
		} finally {
			sink.restore();
		}
	});
});

/** A writable whose every write throws, as a closed pipe's does. */
function brokenPipe(): Writable {
	const pipe = {
		on: () => pipe,
		off: () => pipe,
		once: () => pipe,
		write: () => {
			throw new Error("EPIPE: the client closed stdout");
		},
	};
	return pipe as unknown as Writable;
}

describe("RPC's writer", () => {
	// If this regresses, a guard notice whose frame the writer dropped while it failed counts as delivered.
	it.each(KINDS)("delivers no notice whose write fails, and the sink takes the failure: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		const writer = new RpcOutputWriter(brokenPipe(), () => {});
		try {
			const forwarder = new RpcSessionEventForwarder(frame => writer.write([`${JSON.stringify(frame)}\n`]));
			const error = meet(kind, opened);
			forwarder.forward({ type: "notice", level: "error", message: error.message, source: "session", cause: error });
			expect(isHistoryFailureReported(error)).toBe(false);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([{ work: expect.any(String), error }]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, RPC's orphan sink hands a failure to a writer that already failed, which drops it.
	it.each(KINDS)("hands a failure its failed writer refuses to the earlier sink: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		const writer = new RpcOutputWriter(brokenPipe(), () => {});
		expect(writer.write(["first frame\n"])).toBe(false);
		const restore = registerRpcHistoryFailureSink(frame => writer.write([`${JSON.stringify(frame)}\n`]));
		try {
			const error = meet(kind, opened);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([{ work: expect.any(String), error }]);
		} finally {
			restore();
			sink.restore();
			await opened.manager.close();
		}
	});
});

describe("Hindsight's auto-retain whose turn count meets the fence", () => {
	// If this regresses, a failed read of the turns before the cut rejects up to the held retain timer, an unhandled
	// rejection that ends the process, or the fence it answered no longer reaches the sink.
	it.each(KINDS)("resolves and leaves the fence to the ledger when the count read fails: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const fence = opened.manager.heldHistoryNotLoaded("count the session's user turns");
			const readReducer = opened.manager.readReducer.bind(opened.manager) as (...args: unknown[]) => unknown;
			vi.spyOn(opened.manager, "readReducer").mockImplementation(((...args: unknown[]) => {
				if (args[0] === memoryTranscript.memoryTranscriptReducer) throw fence;
				return readReducer(...args);
			}) as typeof opened.manager.readReducer);
			const readFailure = meet(kind, opened);
			spyOn(memoryTranscript, "readMemoryTranscript").mockRejectedValue(readFailure);
			const state = new HindsightSessionState({
				sessionId: opened.manager.getSessionId(),
				client: {} as never,
				bankId: "bank",
				config: { autoRetain: true, retainEveryNTurns: 1, retainMode: "full", recallCooldownMs: 0 } as never,
				session: { sessionManager: opened.manager } as unknown as AgentSession,
				banksSet: {} as never,
				agentDir: dir.path(),
			});
			await expect(state.maybeRetainOnAgentEnd()).resolves.toBeUndefined();
			opened.manager.flushHistoryFailures();
			expect(sink.reports.map(report => report.error)).toContain(fence);
		} finally {
			vi.restoreAllMocks();
			sink.restore();
			await opened.manager.close();
		}
	});
});
