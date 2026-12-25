/**
 * Contract: a history-guard failure counts as reported only once its route delivered it, and none is lost:
 * - a guard failure extension code lets escape into a core catch (an event handler, a tool, a getter of a transcript
 *   presenter's answer) is recorded again;
 * - every function extension code hands to core is wrapped once at the boundary, which records a guard failure it lets
 *   escape whenever it settles: after a handler's timeout, after a dialog closed, from a component a factory made or
 *   its getter, from a tool definition's getter, from class-instance options, from a hook's handler and from a
 *   callback assigned through the view;
 * - the boundary leaves what is not a guard failure as it was: a listener's ordinary rejection is the bus's to log, one
 *   core drops stays unhandled, and a callable parameter schema and a frozen component reach core whole; a tool
 *   definition's getter hands core one wrapper per function, a presence watcher added twice is one watch, and an
 *   extension reads back the editor factory it installed as that factory;
 * - on a component or provider a factory made, the boundary wraps only what core calls or reads: its interface
 *   members (a provider's file-completion members too) and its getters, each function once, and the callbacks their
 *   answers hold (a completion's `onApplied`, a `custom` overlay's `visible`). The object's own function fields stay
 *   as it made them, its own code reads its members as it holds them and owns a failure it catches from them, core
 *   reads back a callback it assigned, also through an accessor, an object whose member cannot be redefined is bound
 *   through a proxy, and a Container subclass that paints its own rows still draws as rows;
 * - a guard an extension keeps past its callback throws to the extension, whose catch owns the failure;
 * - the extension view answers itself for a member, a clone or an assigned callback, and hides the ledger's members;
 * - a plugin's `newSession` setup reads the new session through the view, a built-in's through the manager itself;
 * - a failure a result carries waits for the result's delivery, also through the owner's close;
 * - an RPC writer that failed, or fails during the write, delivers nothing, and the earlier sink takes the failure, as
 *   it takes one whose sink's promise rejects;
 * - a Hindsight auto-retain whose turn count fails neither rejects nor loses its fence.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import { Type } from "@oh-my-pi/omptype/typebox";
import { sameToolKeys, toolKeyForPrefix } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isExtensionBound } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/boundary";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	testSetExtensionHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionCustomOptions,
	ExtensionLiveStartOptions,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { LoadedHook } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/loader";
import { HookRunner } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { RegisteredToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import * as memoryTranscript from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { registerRpcHistoryFailureSink } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcOutputWriter } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-output";
import { RpcSessionEventForwarder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-events";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	awaitHistoryFailureDelivery,
	type HistoryGuardFailure,
	HistoryGuardRevokedError,
	isHistoryFailureReported,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { type HistoryGuard, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { AutocompleteProvider } from "@oh-my-pi/pi-tui/autocomplete";
import { Editor } from "@oh-my-pi/pi-tui/components/editor";
import { text } from "@oh-my-pi/pi-tui/native/describe";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { getEditorTheme, initTheme } from "@oh-my-pi/pi-tui/theme";
import { type Component, Container, type OverlayOptions, ownDescription } from "@oh-my-pi/pi-tui/tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS as KINDS,
	type HistoryFailureKind,
	keepGuard,
	meetHistoryFailure as meet,
	type OpenedFromCut,
	openFromCut,
	openResumedSession,
	readPastNow,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";
import { PROBE_TEST_TIMEOUT_MS, runProbe } from "../helpers/probe";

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

/** The error each kind of guard failure is. */
const KIND_ERRORS = { fence: SessionHistoryNotLoadedError, revoked: HistoryGuardRevokedError } as const;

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

	// If this regresses, a guard failure a getter of a transcript presenter's answer lets escape only reaches an
	// extension error: core reads the answer after the presenter returned, outside the boundary.
	it("is recorded again from a getter of a transcript presenter's answer", async () => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await presenterRunner(opened, manager => ({
				get compact() {
					manager.getEntries();
					return { label: "never drawn" };
				},
			}));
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
				"withMaintenanceHistory",
				"withMaintenanceHistoryAsync",
				"readMaintenanceReducerWindow",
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
			const forwarder = new RpcSessionEventForwarder(
				frame => writer.write([`${JSON.stringify(frame)}\n`]),
				frame => writer.writeDelivered([`${JSON.stringify(frame)}\n`]),
			);
			const error = meet(kind, opened);
			forwarder.forward({ type: "notice", level: "error", message: error.message, source: "session", cause: error });
			await settle();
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
		writer.write(["first frame\n"]);
		const restore = registerRpcHistoryFailureSink(frame => writer.writeDelivered([`${JSON.stringify(frame)}\n`]));
		try {
			const error = meet(kind, opened);
			opened.manager.flushHistoryFailures();
			// The refused frame answers false once its write settles, and the earlier sink takes the failure then.
			await Bun.sleep(0);
			expect(sink.reports).toEqual([{ work: expect.any(String), error }]);
		} finally {
			restore();
			sink.restore();
			await opened.manager.close();
		}
	});

	/** A forwarder that sends each frame through `writer`, a guard notice's with its delivered answer. */
	const forwarderThrough = (writer: RpcOutputWriter) =>
		new RpcSessionEventForwarder(
			frame => writer.write([`${JSON.stringify(frame)}\n`]),
			frame => writer.writeDelivered([`${JSON.stringify(frame)}\n`]),
		);

	// If this regresses, a guard notice counts as delivered once the writer took its frame, and the write callback that
	// fails afterwards loses the failure.
	it.each(KINDS)("leaves a notice whose write callback fails later to the sink: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		const callbacks: Array<(error?: Error | null) => void> = [];
		const stdout = new Writable({
			write(_chunk, _encoding, callback) {
				callbacks.push(callback);
			},
		});
		stdout.on("error", () => {});
		const writer = new RpcOutputWriter(stdout, () => {});
		try {
			const error = meet(kind, opened);
			forwarderThrough(writer).forward({
				type: "notice",
				level: "error",
				message: error.message,
				source: "session",
				cause: error,
			});
			await settle();
			callbacks.shift()?.(new Error("EPIPE: the reader closed stdout"));
			await settle();
			expect(isHistoryFailureReported(error)).toBe(false);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([{ work: expect.any(String), error }]);
		} finally {
			sink.restore();
			stdout.destroy();
			await opened.manager.close();
		}
	});

	// If this regresses, a guard notice whose frame waits in the spool counts as delivered, and the spool's failure
	// loses the failure.
	it.each(KINDS)("leaves a notice whose spooled frame is lost to the sink: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		await using spoolDir = await TempDir.create("@omp-history-failure-spool-");
		spyOn(TempDir, "createSync").mockReturnValue(spoolDir);
		let release: (() => void) | undefined;
		const stdout = new Writable({
			highWaterMark: 1,
			write(_chunk, _encoding, callback) {
				release = callback;
			},
		});
		const writer = new RpcOutputWriter(stdout, () => {}, 1);
		try {
			writer.write(["first frame\n"]);
			const error = meet(kind, opened);
			forwarderThrough(writer).forward({
				type: "notice",
				level: "error",
				message: error.message,
				source: "session",
				cause: error,
			});
			fs.truncateSync(spoolDir.join("output"), 0);
			release?.();
			await settle();
			await settle();
			expect(isHistoryFailureReported(error)).toBe(false);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([{ work: expect.any(String), error }]);
		} finally {
			vi.restoreAllMocks();
			sink.restore();
			stdout.destroy();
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

/** Lets a promise chain run to its end. */
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

describe("the extension boundary", () => {
	// If this regresses, a plugin handler whose read rejects after the handler's timeout ended the runner's wait loses
	// the failure: the view released it, and nothing observes the handler any more.
	it.each(KINDS)("records a handler's failure that settles after its timeout ended the wait: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		const late = Promise.withResolvers<void>();
		const failed = Promise.withResolvers<void>();
		testSetExtensionHandlerTimeoutMs(20);
		try {
			const runner = await pluginRunner(opened, pi => {
				pi.on("agent_start", async (_event, ctx) => {
					const view = ctx.sessionManager as SessionManager;
					const kept = await keepGuard(view);
					await late.promise;
					try {
						readPastNow(kind, view, kept);
					} finally {
						failed.resolve();
					}
				});
			});
			await runner.emit({ type: "agent_start" });
			late.resolve();
			await failed.promise;
			await settle();
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.anything() },
			]);
		} finally {
			testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a `ctx.ui.custom` factory that rejects after its dialog closed loses the failure: the host's
	// catch settles a dialog that already ended.
	it.each(KINDS)("records a custom factory's failure that settles after its dialog closed: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		const late = Promise.withResolvers<void>();
		const failed = Promise.withResolvers<void>();
		try {
			const runner = await pluginRunner(opened, () => {});
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const host = {
				custom: (factory: (...args: unknown[]) => unknown) => {
					// The dialog closes at once; the host drops what the factory settles with afterwards.
					void Promise.resolve(factory()).catch(() => {});
					return Promise.resolve(undefined);
				},
			} as unknown as ExtensionUIContext;
			await runner.extensionUI(host).custom(async () => {
				await late.promise;
				try {
					readPastNow(kind, view, kept);
				} finally {
					failed.resolve();
				}
				return { render: () => [], invalidate: () => {} };
			});
			late.resolve();
			await failed.promise;
			await settle();
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.anything() },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a component a plugin's factory made, whose render reads a saved view, loses the failure the
	// host's render loop catches.
	it.each(KINDS)("records a failure a factory's component lets escape from render: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, () => {});
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const host = {
				custom: (factory: (...args: unknown[]) => { render(width: number): string[] }) => {
					const component = factory();
					try {
						component.render(80);
					} catch {
						// A render loop that logs a component's throw and draws on.
					}
					return Promise.resolve(undefined);
				},
			} as unknown as ExtensionUIContext;
			await runner.extensionUI(host).custom(() => ({
				render: () => {
					readPastNow(kind, view, kept);
					return [];
				},
				invalidate: () => {},
			}));
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.anything() },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	/** A host whose `custom` makes its factory's component and renders it once; `outcome` is what render answered or threw. */
	function renderingHost(): { host: ExtensionUIContext; outcome: () => unknown } {
		let outcome: unknown;
		const host = {
			custom: (factory: (...args: unknown[]) => { render(width: number): string[] }) => {
				const component = factory();
				try {
					outcome = component.render(80);
				} catch (error) {
					outcome = error;
				}
				return Promise.resolve(undefined);
			},
		} as unknown as ExtensionUIContext;
		return { host, outcome: () => outcome };
	}

	// If this regresses, a component whose render getter reads a saved view loses the failure: the host's render loop
	// catches the throw and only logs it, after the view released it.
	it.each(KINDS)(
		"records a failure a component's getter lets escape, which still throws to the host: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const runner = await pluginRunner(opened, () => {});
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				const rendering = renderingHost();
				await runner.extensionUI(rendering.host).custom(() => ({
					get render() {
						readPastNow(kind, view, kept);
						return () => [];
					},
					invalidate: () => {},
				}));
				const thrown = rendering.outcome();
				expect(thrown).toBeInstanceOf(KIND_ERRORS[kind]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual([
					{ work: expect.stringContaining("an extension did not catch"), error: thrown as HistoryGuardFailure },
				]);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, a plugin tool whose description getter reads a saved view loses the failure: core's read of
	// the description throws past the boundary after the view released it.
	it.each(KINDS)(
		"records a failure a tool definition's getter lets escape, which still throws to core: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				let reading = false;
				const runner = await pluginRunner(opened, pi => {
					pi.registerTool({
						name: "described_from_history",
						label: "described_from_history",
						get description() {
							if (reading) readPastNow(kind, view, kept);
							return "Describes itself from the transcript";
						},
						parameters: Type.Object({}),
						execute: async () => ({ content: [], details: {} }),
					});
				});
				const tool = new RegisteredToolAdapter(runner.getRegisteredTool("described_from_history")!, runner);
				reading = true;
				let thrown: unknown;
				try {
					thrown = tool.description;
				} catch (error) {
					thrown = error;
				}
				expect(thrown).toBeInstanceOf(KIND_ERRORS[kind]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual([
					{ work: expect.stringContaining("an extension did not catch"), error: thrown as HistoryGuardFailure },
				]);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, a function a tool definition's getter answers is a new wrapper on every read: the agent keys
	// each request's declared tools on `intent`, so a tool whose `intent` getter answers one function misses the
	// declared-tools memo on every request.
	it("hands core one wrapper of a function a tool definition's getter answers", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const intent = () => "reads one path";
			const runner = await pluginRunner(opened, pi => {
				pi.registerTool({
					name: "intent_getter",
					label: "intent_getter",
					description: "Reads one path",
					parameters: Type.Object({}),
					get intent() {
						return intent;
					},
					execute: async () => ({ content: [], details: {} }),
				} as never);
			});
			const registered = runner.getRegisteredTool("intent_getter")!;
			expect(isExtensionBound(Reflect.get(registered.definition, "intent"))).toBe(true);
			const tool = new RegisteredToolAdapter(registered, runner);
			expect(sameToolKeys([toolKeyForPrefix(tool)], [toolKeyForPrefix(tool)])).toBe(true);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, binding a host UI whose members are read-only (the frozen no-op UI a headless host hands the
	// runner) throws, and the RPC and print hosts fail as their first handler runs.
	it("builds the extension UI over a host UI whose members are read-only", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const runner = await pluginRunner(opened, () => {});
			const host = Object.freeze({
				custom: async () => undefined,
				select: async () => undefined,
				setWidget: () => {},
			}) as unknown as ExtensionUIContext;
			let ui: ExtensionUIContext | undefined;
			expect(() => {
				ui = runner.extensionUI(host);
			}).not.toThrow();
			expect(await ui?.custom(() => ({ render: () => [], invalidate: () => {} }))).toBeUndefined();
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, an extension that reads back the editor factory it installed gets core's wrapper of it, and its
	// check that its own editor is the one installed (`getEditorComponent() === mine`) fails.
	it("answers the editor factory an extension installed as that very factory", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const runner = await pluginRunner(opened, () => {});
			let installed: unknown;
			const host = {
				setEditorComponent: (factory: unknown) => {
					installed = factory;
				},
				getEditorComponent: () => installed,
			} as unknown as ExtensionUIContext;
			const ui = runner.extensionUI(host);
			const factory = (() => {
				throw new Error("the host never makes the editor here");
			}) as never;
			ui.setEditorComponent(factory);
			expect(isExtensionBound(installed)).toBe(true);
			expect(ui.getEditorComponent()).toBe(factory);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a component a plugin froze no longer renders: the bound component cannot hand the host its
	// members, and the host shows a render error in place of a healthy component.
	it("renders a frozen component a factory made", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const runner = await pluginRunner(opened, () => {});
			const rendering = renderingHost();
			await runner.extensionUI(rendering.host).custom(() =>
				Object.freeze({
					render() {
						return ["x"];
					},
					invalidate() {},
				}),
			);
			expect(rendering.outcome()).toEqual(["x"]);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, dialog options a plugin builds as a class instance reach the host unbound, or lose their own
	// fields where core copies them: a guard failure a callback lets escape into the host is lost, the callback a host
	// calls detached runs without its instance, or the copy has no label and timeout.
	it.each(KINDS)(
		"keeps class-instance dialog options' own fields in a copy and binds every callback: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const runner = await pluginRunner(opened, () => {});
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				class Countdown {
					readonly fired: string[] = [];
					readonly timeout = 5_000;
					#ticks = 0;
					ticked = 0;
					readonly onTimeoutStart = (): void => readPastNow(kind, view, kept);
					readonly onTimeoutReset = function (this: Countdown): void {
						this.#ticks++;
						this.ticked = this.#ticks;
					};
					constructor(readonly label: string) {}
					onTimeout(): void {
						this.fired.push(this.label);
						readPastNow(kind, view, kept);
					}
					get onTick(): () => void {
						return () => readPastNow(kind, view, kept);
					}
				}
				const options = new Countdown("pick a model");
				let copied: { label?: string; timeout?: number } | undefined;
				const thrown: unknown[] = [];
				const host = {
					select: (
						_title: string,
						_choices: string[],
						dialogOptions?: {
							label?: string;
							timeout?: number;
							onTimeoutStart?: () => void;
							onTimeoutReset?: () => void;
							onTimeout?: () => void;
							onTick?: () => void;
						},
					) => {
						// Core spreads the options it keeps; a method of the class stays on the options themselves.
						const copy = { ...dialogOptions };
						copied = { label: copy.label, timeout: copy.timeout };
						const callbacks = [copy.onTimeoutStart, dialogOptions?.onTimeout, dialogOptions?.onTick];
						try {
							copy.onTimeoutReset?.();
						} catch (error) {
							thrown.push(error);
						}
						for (const callback of callbacks) {
							try {
								callback?.();
							} catch (error) {
								// A dialog timer that logs its callback's throw.
								thrown.push(error);
							}
						}
						return Promise.resolve(undefined);
					},
				} as unknown as ExtensionUIContext;
				await runner.extensionUI(host).select("Model", ["a"], options);
				expect(copied).toEqual({ label: "pick a model", timeout: 5_000 });
				expect(options.fired).toEqual(["pick a model"]);
				expect(options.ticked).toBe(1);
				expect(thrown).toEqual([
					expect.any(KIND_ERRORS[kind]),
					expect.any(KIND_ERRORS[kind]),
					expect.any(KIND_ERRORS[kind]),
				]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual(
					thrown.map(error => ({
						work: expect.stringContaining("an extension did not catch"),
						error: error as HistoryGuardFailure,
					})),
				);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, a callback a plugin's options answer through a getter reaches the host unbound, and a guard
	// failure it lets escape into the host is lost.
	it.each(KINDS)("binds a callback an options getter answers: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, () => {});
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const thrown: unknown[] = [];
			const host = {
				select: (_title: string, _choices: string[], dialogOptions?: { onTimeout?: () => void }) => {
					const copy = { ...dialogOptions };
					try {
						copy.onTimeout?.();
					} catch (error) {
						thrown.push(error);
					}
					return Promise.resolve(undefined);
				},
			} as unknown as ExtensionUIContext;
			await runner.extensionUI(host).select("Model", ["a"], {
				get onTimeout() {
					return () => readPastNow(kind, view, kept);
				},
			});
			expect(thrown).toEqual([expect.any(KIND_ERRORS[kind])]);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: thrown[0] as HistoryGuardFailure },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a guard failure a plugin's renderer lets escape before the session's runner exists (a factory
	// bound while a session starts) is lost: the boundary had no recorder yet.
	it.each(KINDS)(
		"records a failure extension code lets escape before the runner exists, once it does: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				const runtime = new ExtensionRuntime();
				const extension = await loadExtensionFromFactory(
					pi => {
						pi.registerMessageRenderer("probe", () => {
							readPastNow(kind, view, kept);
							return undefined;
						});
					},
					dir.path(),
					new EventBus(),
					runtime,
					"<inline-early>",
				);
				const render = extension.messageRenderers.get("probe")!;
				expect(() => render({} as never, {} as never, {} as never)).toThrow(KIND_ERRORS[kind]);
				new ExtensionRunner([extension], runtime, dir.path(), opened.manager, new ModelRegistry(authStorage));
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual([
					{ work: expect.stringContaining("an extension did not catch"), error: expect.any(KIND_ERRORS[kind]) },
				]);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, core cannot read back a callback it set on a plugin's component (an editor's onEscape), or a
	// component that hands itself out (`tui.setFocus(this)`) hands out an object core does not hold.
	it("keeps one identity for a component core writes a callback to and that hands itself out", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const runner = await pluginRunner(opened, () => {});
			type Editor = { render(width: number): string[]; invalidate(): void; onEscape?: () => void };
			const focused: unknown[] = [];
			const held: Editor[] = [];
			const onEscape = () => {};
			const host = {
				custom: (factory: () => Editor) => {
					const component = factory();
					component.onEscape = onEscape;
					component.render(80);
					held.push(component);
					return Promise.resolve(undefined);
				},
			} as unknown as ExtensionUIContext;
			const ui = runner.extensionUI(host);
			await ui.custom(() => ({
				render(this: Editor) {
					focused.push(this);
					return [];
				},
				invalidate() {},
			}));
			await ui.custom(() => Object.seal({ render: () => [], invalidate() {}, onEscape: undefined }));
			expect(held.map(component => component.onEscape)).toEqual([onEscape, onEscape]);
			expect(held[1]!.onEscape).toBe(onEscape);
			expect(focused).toHaveLength(1);
			expect(focused[0]).toBe(held[0]);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a function a plugin's component assigns after binding (a render it swaps in, an editor's
	// onEscape it sets from handleInput) reaches core unbound, and a guard failure it lets escape into core's catch is
	// lost; or core no longer reads back the onEscape it installed (the MCP prompt checks `editor.onEscape === installed`).
	it.each(KINDS)(
		"binds a callback a component assigns after binding, and keeps the one core assigns: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const runner = await pluginRunner(opened, () => {});
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				type Editor = {
					render(width: number): string[];
					invalidate(): void;
					handleInput(data: string): void;
					getText(): string;
					setText(text: string): void;
					onEscape?: () => void;
				};
				const installed = () => {};
				let readBack: unknown;
				const thrown: unknown[] = [];
				const host = {
					custom: (factory: () => Editor) => {
						const editor = factory();
						editor.onEscape = installed;
						readBack = editor.onEscape;
						editor.handleInput("\x1b");
						for (const call of [() => editor.onEscape?.(), () => editor.render(80)]) {
							try {
								call();
							} catch (error) {
								// An input loop that logs a component's throw and goes on.
								thrown.push(error);
							}
						}
						return Promise.resolve(undefined);
					},
				} as unknown as ExtensionUIContext;
				await runner.extensionUI(host).custom((): Editor => ({
					render: () => [],
					invalidate() {},
					getText: () => "",
					setText() {},
					handleInput(this: Editor) {
						this.render = () => {
							readPastNow(kind, view, kept);
							return [];
						};
						this.onEscape = () => readPastNow(kind, view, kept);
					},
				}));
				expect(readBack).toBe(installed);
				expect(thrown).toEqual([expect.any(KIND_ERRORS[kind]), expect.any(KIND_ERRORS[kind])]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual(
					thrown.map(error => ({
						work: expect.stringContaining("an extension did not catch"),
						error: error as HistoryGuardFailure,
					})),
				);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, the boundary wraps a component's own function fields: a listener it removes from its emitter
	// in dispose stays subscribed, a debounced field loses its `cancel`, and a class it stored no longer constructs.
	it("leaves a component's own function fields as it made them", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const runner = await pluginRunner(opened, () => {});
			class Row {
				constructor(readonly label: string) {}
			}
			class Panel {
				readonly Row = Row;
				readonly save = Object.assign((): void => {}, { cancel: (): void => {} });
				readonly onData = (_chunk: string): void => {};
				constructor(readonly emitter: EventEmitter) {
					emitter.on("data", this.onData);
				}
				render(): string[] {
					return [new this.Row("row").label];
				}
				invalidate(): void {}
				dispose(): void {
					this.emitter.off("data", this.onData);
					this.save.cancel();
				}
			}
			const emitter = new EventEmitter();
			const outcome = (call: () => unknown): unknown => {
				try {
					return call();
				} catch (error) {
					return error;
				}
			};
			let seen: unknown;
			const host = {
				custom: (factory: () => Panel) => {
					const panel = factory();
					seen = {
						listener: panel.onData === emitter.listeners("data")[0],
						cancel: typeof panel.save.cancel,
						rendered: outcome(() => panel.render()),
						disposed: outcome(() => panel.dispose()),
						listeners: emitter.listenerCount("data"),
					};
					return Promise.resolve(undefined);
				},
			} as unknown as ExtensionUIContext;
			await runner.extensionUI(host).custom(() => new Panel(emitter));
			expect(seen).toEqual({
				listener: true,
				cancel: "function",
				rendered: ["row"],
				disposed: undefined,
				listeners: 0,
			});
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a component's own code reads its interface members and getters through the boundary: a
	// method it compares with the one it stored (`this.render === stored`) or a function its getter answers is a
	// wrapper it never made.
	it("hands a component's own code its members as it holds them, and core the bound ones", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const runner = await pluginRunner(opened, () => {});
			let storedRender: unknown;
			const paint = (): string[] => [];
			let ownCode: unknown;
			class Probe {
				constructor() {
					storedRender = this.render;
				}
				get paint(): () => string[] {
					return paint;
				}
				render(): string[] {
					return [];
				}
				invalidate(): void {}
				handleInput(_data: string): void {
					ownCode = { render: this.render === storedRender, paint: this.paint === paint };
				}
			}
			let core: unknown;
			const host = {
				custom: (factory: () => Probe) => {
					const probe = factory();
					probe.handleInput("x");
					core = { render: isExtensionBound(probe.render), paint: isExtensionBound(probe.paint) };
					return Promise.resolve(undefined);
				},
			} as unknown as ExtensionUIContext;
			await runner.extensionUI(host).custom(() => new Probe());
			expect(ownCode).toEqual({ render: true, paint: true });
			expect(core).toEqual({ render: true, paint: true });
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a guard failure a component's own code catches from its own method or getter is recorded as
	// one it let escape, and the turn's end reports a failure the component handled; or one core's catch takes from
	// the same method is lost.
	it.each(KINDS)(
		"leaves a failure a component catches from its own member or getter to it, and records one core catches: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const runner = await pluginRunner(opened, () => {});
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				const ownCatch: unknown[] = [];
				class Probe {
					get summary(): string {
						readPastNow(kind, view, kept);
						return "summary";
					}
					render(): string[] {
						return [];
					}
					invalidate(): void {
						readPastNow(kind, view, kept);
					}
					handleInput(_data: string): void {
						for (const own of [() => this.invalidate(), () => this.summary]) {
							try {
								own();
							} catch (error) {
								ownCatch.push(error);
							}
						}
					}
				}
				const coreCatch: unknown[] = [];
				const host = {
					custom: (factory: () => Probe) => {
						const probe = factory();
						probe.handleInput("x");
						try {
							probe.invalidate();
						} catch (error) {
							coreCatch.push(error);
						}
						return Promise.resolve(undefined);
					},
				} as unknown as ExtensionUIContext;
				await runner.extensionUI(host).custom(() => new Probe());
				expect(ownCatch).toEqual([expect.any(KIND_ERRORS[kind]), expect.any(KIND_ERRORS[kind])]);
				expect(coreCatch).toEqual([expect.any(KIND_ERRORS[kind])]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual([
					{
						work: expect.stringContaining("an extension did not catch"),
						error: coreCatch[0] as HistoryGuardFailure,
					},
				]);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, a plugin's component that extends pi-tui's Container and paints its own rows (by a method, by a
	// render it holds on the instance, or by one assigned to a plain Container) reaches the native renderer as
	// Container's empty column: the boundary's own accessors hide that it inherits that description.
	it("draws a plugin's Container that paints its own rows as rows, and describes one that describes itself", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const runner = await pluginRunner(opened, () => {});
			class PaintedRows extends Container {
				override render(): readonly string[] {
					return ["PAINTED-ROW"];
				}
			}
			class DescribedRows extends Container {
				override render(): readonly string[] {
					return ["DESCRIBED-ROW"];
				}
				override describe(): NativeNode {
					return text("DESCRIBED");
				}
			}
			class Panel extends Container {
				constructor() {
					super();
					this.render = (_width: number): readonly string[] => ["PANEL-ROW"];
				}
			}
			const assigned = (): Container => {
				const container = new Container();
				container.render = (_width: number): readonly string[] => ["ASSIGNED-ROW"];
				return container;
			};
			const held: Component[] = [];
			const host = {
				custom: (factory: () => Component) => {
					held.push(factory());
					return Promise.resolve(undefined);
				},
			} as unknown as ExtensionUIContext;
			const ui = runner.extensionUI(host);
			await ui.custom(() => new PaintedRows());
			await ui.custom(() => new DescribedRows());
			await ui.custom(() => new Panel());
			await ui.custom(assigned);
			const cx: DescribeContext = {
				cols: 80,
				reduceMotion: false,
				dark: true,
				supports: () => true,
				feature: () => false,
			};
			const plain = [new PaintedRows(), new DescribedRows(), new Panel(), assigned()];
			const expected = [null, text("DESCRIBED"), null, null];
			expect(plain.map(component => ownDescription(component, cx))).toEqual(expected);
			expect(held.map(component => ownDescription(component, cx))).toEqual(expected);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a component that defined its render non-configurable is bound in place, which cannot redefine
	// that member: core calls the render raw, and a guard failure it lets escape into core's catch is lost. Or a
	// component that fixed only another member (a label getter) becomes a proxy, which no longer is the object its own
	// code hands out (`tui.setFocus(this)`).
	it.each(KINDS)(
		"records a failure from a fixed render, and binds a fixed label's component in place: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const runner = await pluginRunner(opened, () => {});
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				const fencedRender = (_width: number): string[] => {
					readPastNow(kind, view, kept);
					return [];
				};
				const dataMember = Object.defineProperty({ render: fencedRender, invalidate() {} }, "render", {
					value: fencedRender,
					enumerable: true,
					writable: true,
					configurable: false,
				});
				const getterMember = Object.defineProperty({ render: fencedRender, invalidate() {} }, "render", {
					get: () => fencedRender,
					enumerable: true,
					configurable: false,
				});
				const fixedLabel = Object.defineProperty({ render: fencedRender, invalidate() {} }, "label", {
					get: () => "fixed",
					enumerable: true,
					configurable: false,
				});
				const held: unknown[] = [];
				const thrown: unknown[] = [];
				const host = {
					custom: (factory: () => { render(width: number): string[] }) => {
						const component = factory();
						held.push(component);
						try {
							component.render(80);
						} catch (error) {
							// A render loop that logs a component's throw and draws on.
							thrown.push(error);
						}
						return Promise.resolve(undefined);
					},
				} as unknown as ExtensionUIContext;
				const ui = runner.extensionUI(host);
				await ui.custom(() => dataMember);
				await ui.custom(() => getterMember);
				await ui.custom(() => fixedLabel);
				expect(held[2]).toBe(fixedLabel);
				expect(thrown).toEqual([
					expect.any(KIND_ERRORS[kind]),
					expect.any(KIND_ERRORS[kind]),
					expect.any(KIND_ERRORS[kind]),
				]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual(
					thrown.map(error => ({
						work: expect.stringContaining("an extension did not catch"),
						error: error as HistoryGuardFailure,
					})),
				);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, an accessor-backed member reads as a new wrapper on each read core makes; or an editor whose
	// onEscape is an accessor hands core back a wrapper of the callback core installed (the MCP prompt's
	// `editor.onEscape === installed` check fails), or hands core unbound one the editor set itself, whose failure
	// is lost.
	it.each(KINDS)(
		"binds an accessor member once per function, and reads back the callback core assigned through one: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const runner = await pluginRunner(opened, () => {});
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				class AccessorEditor {
					#escape: (() => void) | undefined;
					readonly #paint = (): string[] => [];
					get render(): (width: number) => string[] {
						return this.#paint;
					}
					get onEscape(): (() => void) | undefined {
						return this.#escape;
					}
					set onEscape(handler: (() => void) | undefined) {
						this.#escape = handler;
					}
					invalidate(): void {}
					getText(): string {
						return "";
					}
					setText(_value: string): void {}
					handleInput(_data: string): void {
						this.onEscape = () => readPastNow(kind, view, kept);
					}
				}
				const installed = (): void => {};
				let seen: unknown;
				const thrown: unknown[] = [];
				const host = {
					custom: (factory: () => AccessorEditor) => {
						const editor = factory();
						const renders = [editor.render, editor.render];
						editor.onEscape = installed;
						const readBack = editor.onEscape;
						editor.handleInput("\x1b");
						const ownEscape = editor.onEscape;
						try {
							ownEscape?.();
						} catch (error) {
							thrown.push(error);
						}
						seen = {
							oneRenderWrapper: renders[0] === renders[1] && isExtensionBound(renders[0]),
							readBackInstalled: readBack === installed,
							ownEscapeBound: isExtensionBound(ownEscape),
						};
						return Promise.resolve(undefined);
					},
				} as unknown as ExtensionUIContext;
				await runner.extensionUI(host).custom(() => new AccessorEditor());
				expect(seen).toEqual({ oneRenderWrapper: true, readBackInstalled: true, ownEscapeBound: true });
				expect(thrown).toEqual([expect.any(KIND_ERRORS[kind])]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual([
					{ work: expect.stringContaining("an extension did not catch"), error: thrown[0] as HistoryGuardFailure },
				]);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	/** A host that keeps the provider its autocomplete provider factory makes. */
	function providerHost(): { host: ExtensionUIContext; provider: () => AutocompleteProvider } {
		let made: AutocompleteProvider | undefined;
		const host = {
			addAutocompleteProvider: (factory: (current: AutocompleteProvider) => AutocompleteProvider) => {
				made = factory({} as AutocompleteProvider);
			},
		} as unknown as ExtensionUIContext;
		return { host, provider: () => made! };
	}

	// If this regresses, a provider's file-completion members, which the editor calls on Tab, reach core unbound when
	// the provider assigns them after binding, and a guard failure they let escape into core's catch is lost.
	it.each(KINDS)("binds the file-completion members a provider assigns after binding: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, () => {});
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const providing = providerHost();
			runner.extensionUI(providing.host).addAutocompleteProvider(() => ({
				getSuggestions(this: AutocompleteProvider) {
					this.shouldTriggerFileCompletion = () => {
						readPastNow(kind, view, kept);
						return true;
					};
					this.getForceFileSuggestions = async () => {
						readPastNow(kind, view, kept);
						return null;
					};
					return Promise.resolve(null);
				},
				applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
			}));
			const provider = providing.provider();
			await provider.getSuggestions([""], 0, 0);
			const thrown: unknown[] = [];
			try {
				provider.shouldTriggerFileCompletion?.([""], 0, 0);
			} catch (error) {
				thrown.push(error);
			}
			try {
				await provider.getForceFileSuggestions?.([""], 0, 0);
			} catch (error) {
				thrown.push(error);
			}
			expect(thrown).toEqual([expect.any(KIND_ERRORS[kind]), expect.any(KIND_ERRORS[kind])]);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual(
				thrown.map(error => ({
					work: expect.stringContaining("an extension did not catch"),
					error: error as HistoryGuardFailure,
				})),
			);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, the onApplied callback a provider's applyCompletion answers, which core calls after the
	// completion is applied, reaches core unbound, and a guard failure it lets escape into core's catch is lost.
	it.each(KINDS)("binds the onApplied callback a provider's applyCompletion answers: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, () => {});
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const providing = providerHost();
			runner.extensionUI(providing.host).addAutocompleteProvider(() => ({
				getSuggestions: () => Promise.resolve(null),
				applyCompletion: (lines, cursorLine, cursorCol) => ({
					lines,
					cursorLine,
					cursorCol,
					onApplied: () => readPastNow(kind, view, kept),
				}),
			}));
			const answer = providing.provider().applyCompletion([""], 0, 0, { value: "x", label: "x" }, "");
			const thrown: unknown[] = [];
			try {
				answer.onApplied?.();
			} catch (error) {
				thrown.push(error);
			}
			expect(thrown).toEqual([expect.any(KIND_ERRORS[kind])]);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: thrown[0] as HistoryGuardFailure },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a completion a provider answers as a class instance loses what its class holds (a `lines`
	// getter) on its way to core, which then applies a completion with no lines; or its onApplied reaches core unbound.
	it.each(KINDS)("keeps a class-instance completion answer whole and binds its onApplied: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, () => {});
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			class Applied {
				readonly #lines: string[];
				readonly cursorLine = 0;
				readonly cursorCol = 2;
				constructor(lines: string[]) {
					this.#lines = lines;
				}
				get lines(): string[] {
					return this.#lines;
				}
				onApplied(): void {
					readPastNow(kind, view, kept);
				}
			}
			const providing = providerHost();
			runner.extensionUI(providing.host).addAutocompleteProvider(() => ({
				getSuggestions: () => Promise.resolve(null),
				applyCompletion: lines => new Applied(lines.map(line => `${line}!`)),
			}));
			const answer = providing.provider().applyCompletion(["x"], 0, 1, { value: "x", label: "x" }, "");
			expect({ lines: answer.lines, cursorCol: answer.cursorCol }).toEqual({ lines: ["x!"], cursorCol: 2 });
			const thrown: unknown[] = [];
			try {
				answer.onApplied?.();
			} catch (error) {
				thrown.push(error);
			}
			expect(thrown).toEqual([expect.any(KIND_ERRORS[kind])]);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: thrown[0] as HistoryGuardFailure },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a completion answer a provider froze, or whose onApplied is an accessor it cannot redefine,
	// reaches core as it is: core calls its onApplied unbound, and a guard failure it lets escape is lost.
	it.each(KINDS)(
		"binds the onApplied of a frozen completion answer and of a fixed onApplied accessor: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const runner = await pluginRunner(opened, () => {});
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				const fencedApplied = (): void => readPastNow(kind, view, kept);
				const answers = [
					Object.freeze({ lines: ["x"], cursorLine: 0, cursorCol: 1, onApplied: fencedApplied }),
					Object.defineProperty({ lines: ["x"], cursorLine: 0, cursorCol: 1 }, "onApplied", {
						get: () => fencedApplied,
						enumerable: true,
						configurable: false,
					}),
				];
				const providing = providerHost();
				runner.extensionUI(providing.host).addAutocompleteProvider(() => ({
					getSuggestions: () => Promise.resolve(null),
					applyCompletion: () => answers.shift()!,
				}));
				const thrown: unknown[] = [];
				const bound: boolean[] = [];
				for (let made = 0; made < 2; made++) {
					const answer = providing.provider().applyCompletion(["x"], 0, 1, { value: "x", label: "x" }, "");
					bound.push(isExtensionBound(answer.onApplied));
					try {
						answer.onApplied?.();
					} catch (error) {
						thrown.push(error);
					}
				}
				expect(bound).toEqual([true, true]);
				expect(thrown).toEqual([expect.any(KIND_ERRORS[kind]), expect.any(KIND_ERRORS[kind])]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual(
					thrown.map(error => ({
						work: expect.stringContaining("an extension did not catch"),
						error: error as HistoryGuardFailure,
					})),
				);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, the boundary reads a completion answer's onApplied when the answer is made, before the editor
	// applies it: an answer whose onApplied depends on what the editor read first (its lines) hands core a stale one.
	it("reads a completion answer's onApplied when the editor applying it reads it", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			await initTheme();
			const runner = await pluginRunner(opened, () => {});
			const applied: string[] = [];
			class Answer {
				#stage = "made";
				readonly cursorLine = 0;
				readonly cursorCol = 2;
				get lines(): string[] {
					this.#stage = "lines read";
					return ["@x"];
				}
				get onApplied(): () => void {
					const stage = this.#stage;
					return () => applied.push(stage);
				}
			}
			const editor = new Editor(getEditorTheme());
			const host = {
				addAutocompleteProvider: (factory: (current: AutocompleteProvider) => AutocompleteProvider) => {
					editor.setAutocompleteProvider(factory({} as AutocompleteProvider));
				},
			} as unknown as ExtensionUIContext;
			runner.extensionUI(host).addAutocompleteProvider(() => ({
				getSuggestions: () => Promise.resolve({ items: [{ value: "@x", label: "x" }], prefix: "@" }),
				applyCompletion: () => new Answer(),
			}));
			while (!editor.isShowingAutocomplete()) {
				const updated = Promise.withResolvers<void>();
				editor.onAutocompleteUpdate = () => updated.resolve();
				if (editor.getText() === "") editor.handleInput("@");
				await updated.promise;
			}
			editor.handleInput("\t");
			expect({ text: editor.getText(), applied }).toEqual({ text: "@x", applied: ["lines read"] });
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, `custom` reads a dialog's overlay options when it is called: a getter that reads state the
	// component factory sets sees none, a dialog that is no overlay runs it anyway, and its throw escapes `custom`'s
	// call instead of rejecting the dialog's promise.
	it("reads a custom dialog's overlay options only when the host reads them", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const runner = await pluginRunner(opened, () => {});
			const read: unknown[] = [];
			const host = {
				custom: (factory: () => unknown, options?: ExtensionCustomOptions) => {
					factory();
					return Promise.resolve().then(() => {
						if (!options?.overlay) return;
						const overlayOptions = options.overlayOptions;
						read.push(typeof overlayOptions === "function" ? overlayOptions() : overlayOptions);
					});
				},
			} as unknown as ExtensionUIContext;
			const ui = runner.extensionUI(host);
			let width: number | undefined;
			await ui.custom(
				() => {
					width = 40;
					return { render: () => [], invalidate() {} };
				},
				{
					overlay: true,
					get overlayOptions(): OverlayOptions {
						return { width };
					},
				},
			);
			let notOverlayReads = 0;
			await ui.custom(() => ({ render: () => [], invalidate() {} }), {
				overlay: false,
				get overlayOptions(): OverlayOptions {
					notOverlayReads++;
					return {};
				},
			});
			let dialog: Promise<unknown> | undefined;
			let callError: unknown;
			try {
				dialog = ui.custom(() => ({ render: () => [], invalidate() {} }), {
					overlay: true,
					get overlayOptions(): OverlayOptions {
						throw new Error("no layout yet");
					},
				});
			} catch (error) {
				callError = error;
			}
			const rejection = await dialog?.then(
				() => "resolved",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect({ read, notOverlayReads, callError, rejection }).toEqual({
				read: [{ width: 40 }],
				notOverlayReads: 0,
				callError: undefined,
				rejection: "no layout yet",
			});
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, the visible callback of a `custom` dialog's overlay options, which core calls on each layout
	// after `custom` returned, reaches core unbound, also when an overlay options factory answers it, and a guard
	// failure it lets escape into core's catch is lost.
	it.each(KINDS)("binds the visible callback of a custom dialog's overlay options, static or made: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, () => {});
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const visible = (_columns: number, _rows: number): boolean => {
				readPastNow(kind, view, kept);
				return true;
			};
			const given: Array<OverlayOptions | (() => OverlayOptions) | undefined> = [];
			const host = {
				custom: (_factory: unknown, options?: ExtensionCustomOptions) => {
					given.push(options?.overlayOptions);
					return Promise.resolve(undefined);
				},
			} as unknown as ExtensionUIContext;
			const ui = runner.extensionUI(host);
			const component = () => ({ render: () => [], invalidate() {} });
			await ui.custom(component, { overlay: true, overlayOptions: { visible } });
			await ui.custom(component, { overlay: true, overlayOptions: () => ({ visible }) });
			const thrown: unknown[] = [];
			for (const overlayOptions of given) {
				const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
				try {
					resolved?.visible?.(80, 24);
				} catch (error) {
					thrown.push(error);
				}
			}
			expect(thrown).toEqual([expect.any(KIND_ERRORS[kind]), expect.any(KIND_ERRORS[kind])]);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual(
				thrown.map(error => ({
					work: expect.stringContaining("an extension did not catch"),
					error: error as HistoryGuardFailure,
				})),
			);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, an extension editor's onEscape or borderColor, assigned after an await (so its slot keeps it
	// unbound), loses the guard failure it lets escape where core calls it directly: the stop control runs onEscape,
	// and the TUI's stop runs borderColor to cache the next launch's composer border.
	it.each(KINDS)(
		"records a failure an editor's late onEscape or borderColor lets escape where core calls it directly: %s",
		async kind => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, cwd: dir.path() });
			await initTheme();
			const resumed = await openResumedSession(file, dir.path());
			const sink = captureHistoryFailureSink();
			const mode = new InteractiveMode(resumed.session, "test");
			const coreEditor = mode.editor;
			// The stop caches the border only for a session whose default model resolves.
			const model = resumed.session.model!;
			resumed.session.settings.setModelRole("default", `${model.provider}/${model.id}`);
			const available = vi.spyOn(resumed.session.modelRegistry, "getAvailable").mockReturnValue([model]);
			try {
				const runner = await pluginRunner(resumed, () => {});
				const view = resumed.manager.extensionView();
				const kept = await keepGuard(view);
				type Editor = {
					render(width: number): string[];
					invalidate(): void;
					getText(): string;
					setText(text: string): void;
					arm(): Promise<void>;
					onEscape?: () => void;
					borderColor?: (text: string) => string;
				};
				const held: Editor[] = [];
				const host = {
					custom: (factory: () => Editor) => {
						held.push(factory());
						return Promise.resolve(undefined);
					},
				} as unknown as ExtensionUIContext;
				await runner.extensionUI(host).custom((): Editor => ({
					render: () => [],
					invalidate() {},
					getText: () => "",
					setText() {},
					async arm(this: Editor) {
						await Promise.resolve();
						this.onEscape = () => readPastNow(kind, view, kept);
						this.borderColor = border => {
							readPastNow(kind, view, kept);
							return border;
						};
					},
				}));
				const editor = held[0]!;
				await editor.arm();
				mode.editor = editor as unknown as InteractiveMode["editor"];
				const thrown: unknown[] = [];
				for (const coreCall of [() => mode.interruptFromPointer(), () => mode.stop()]) {
					try {
						coreCall();
					} catch (error) {
						thrown.push(error);
					}
				}
				expect(thrown).toEqual([expect.any(KIND_ERRORS[kind]), expect.any(KIND_ERRORS[kind])]);
				resumed.manager.flushHistoryFailures();
				expect(sink.reports).toEqual(
					thrown.map(error => ({
						work: expect.stringContaining("an extension did not catch"),
						error: error as HistoryGuardFailure,
					})),
				);
			} finally {
				// The stop the failure cut short runs again in full, with the core editor and nothing to cache.
				mode.editor = coreEditor;
				available.mockReturnValue([]);
				mode.stop();
				vi.restoreAllMocks();
				sink.restore();
				await resumed.close();
				resetSettingsForTest();
			}
		},
	);

	// If this regresses, a store of the loader holds a function the boundary did not wrap, and core reaches it raw.
	it("leaves only wrapped functions in a loaded extension's stores", async () => {
		const runtime = new ExtensionRuntime();
		const noop = () => {};
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("agent_start", noop);
				pi.registerCommand("probe", { handler: async () => {}, getArgumentCompletions: () => null });
				pi.registerShortcut("ctrl+alt+p", { handler: noop });
				pi.registerTool({
					name: "probe_tool",
					label: "probe_tool",
					description: "probe",
					parameters: Type.Object({}),
					execute: async () => ({ content: [], details: {} }),
					renderCall: () => ({ render: () => [], invalidate: noop }),
				});
				pi.registerMessageRenderer("probe", () => undefined);
				pi.registerAssistantThinkingRenderer(() => undefined);
				pi.registerAssistantTextRenderer(() => undefined);
				pi.registerTranscriptPresenter(() => undefined);
				pi.registerFileWriteFallback(async () => false);
				pi.registerFileDeleteFallback(async () => false);
				pi.registerComposerShape({ label: "Probe", style: { id: "probe-shape", renderRow: () => [] } as never });
				pi.registerProvider("probe-provider", {
					streamSimple: (() => undefined) as never,
					fetchDynamicModels: async () => [],
				});
			},
			dir.path(),
			new EventBus(),
			runtime,
			"<inline-stores>",
		);
		const stored: Array<[string, unknown]> = [];
		for (const [event, handlers] of extension.handlers)
			for (const h of handlers) stored.push([`handler ${event}`, h]);
		for (const command of extension.commands.values()) {
			stored.push(["command handler", command.handler], ["command completions", command.getArgumentCompletions]);
		}
		for (const shortcut of extension.shortcuts.values()) stored.push(["shortcut handler", shortcut.handler]);
		for (const tool of extension.tools.values()) {
			stored.push(["tool execute", tool.definition.execute], ["tool renderCall", tool.definition.renderCall]);
		}
		for (const renderer of extension.messageRenderers.values()) stored.push(["message renderer", renderer]);
		for (const r of extension.assistantThinkingRenderers) stored.push(["thinking renderer", r]);
		for (const r of extension.assistantTextRenderers) stored.push(["text renderer", r]);
		for (const p of extension.transcriptPresenters) stored.push(["transcript presenter", p]);
		for (const f of extension.fileWriteFallbackHandlers) stored.push(["write fallback", f]);
		for (const f of extension.fileDeleteFallbackHandlers) stored.push(["delete fallback", f]);
		stored.push(["composer row", extension.composerShapes.get("probe-shape")?.style.renderRow]);
		const provider = runtime.pendingProviderRegistrations[0]?.config;
		stored.push(["provider stream", provider?.streamSimple], ["provider model fetch", provider?.fetchDynamicModels]);
		expect(stored.length).toBe(15);
		expect(stored.filter(([, fn]) => !isExtensionBound(fn)).map(([name]) => name)).toEqual([]);
	});

	// If this regresses, a plugin tool whose parameters are an omptype schema, which is callable, reaches the model with
	// no parameter schema: the loader stores a wrapped function in place of the schema.
	it("keeps a callable parameter schema as the schema itself", async () => {
		const parameters = Type.Object({ path: Type.String() });
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.registerTool({
					name: "schema_probe",
					label: "schema_probe",
					description: "Reads one path",
					parameters,
					execute: async () => ({ content: [], details: {} }),
				});
			},
			dir.path(),
			new EventBus(),
			new ExtensionRuntime(),
			"<inline-schema>",
		);
		const definition = extension.tools.get("schema_probe")!.definition;
		expect(toolWireSchema(definition)).toEqual({
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
			additionalProperties: false,
		});
		expect(definition.parameters).toBe(parameters);
	});

	// If this regresses, a live session's observers (onPhase, onTranscript, onEnd) reach the live controller unbound,
	// and a guard failure they let escape into its catch, which only logs, is lost.
	it.each(KINDS)("records a failure a live session's observers let escape into the host: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const runner = await pluginRunner(opened, () => {});
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const thrown: unknown[] = [];
			runner.initialize(
				{} as never,
				{
					startLive: async (options: ExtensionLiveStartOptions) => {
						const notifications = [
							() => options.onPhase?.("listening"),
							() => options.onTranscript?.({} as never),
							() => options.onEnd?.(),
						];
						for (const notify of notifications) {
							try {
								notify();
							} catch (error) {
								// The live controller's notifyRemote, which logs an observer's throw and goes on.
								thrown.push(error);
							}
						}
						return {} as never;
					},
				} as never,
			);
			const fenced = (): void => readPastNow(kind, view, kept);
			await runner.createContext().startLive?.({ onPhase: fenced, onTranscript: fenced, onEnd: fenced } as never);
			expect(thrown).toEqual([
				expect.any(KIND_ERRORS[kind]),
				expect.any(KIND_ERRORS[kind]),
				expect.any(KIND_ERRORS[kind]),
			]);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual(
				thrown.map(error => ({
					work: expect.stringContaining("an extension did not catch"),
					error: error as HistoryGuardFailure,
				})),
			);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, the onUpdate a plugin passes to `ctx.invokeTool` reaches the native tool unbound, and a guard
	// failure it lets escape into the native tool's call is lost.
	it.each(KINDS)(
		"records a failure an explicit invokeTool onUpdate lets escape into the native tool: %s",
		async kind => {
			const opened = await openFromCut(file, dir.path());
			const sink = captureHistoryFailureSink();
			try {
				const runner = await pluginRunner(opened, () => {});
				const view = opened.manager.extensionView();
				const kept = await keepGuard(view);
				const thrown: unknown[] = [];
				const native = {
					name: "bash",
					label: "Bash",
					description: "native bash",
					parameters: Type.Object({ command: Type.String() }),
					execute: async (_id: string, _params: unknown, _signal?: AbortSignal, onUpdate?: () => void) => {
						try {
							onUpdate?.();
						} catch (error) {
							thrown.push(error);
						}
						return { content: [], details: {} };
					},
				};
				runner.setNativeToolResolver(name =>
					name === "bash" ? { tool: native as never, makeContext: () => ({}) as never } : undefined,
				);
				const ctx = runner.createContext(undefined, { toolName: "bash" });
				await ctx.invokeTool?.({ command: "echo hi" }, { onUpdate: () => readPastNow(kind, view, kept) });
				expect(thrown).toEqual([expect.any(KIND_ERRORS[kind])]);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual([
					{ work: expect.stringContaining("an extension did not catch"), error: thrown[0] as HistoryGuardFailure },
				]);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);

	// If this regresses, an extension factory run again in a later session, which reads a view it kept from an
	// earlier one, loses the guard failure it lets escape: the loader turns the throw into a load error.
	it.each(KINDS)("records a failure an extension factory lets escape, once the runner exists: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const runtime = new ExtensionRuntime();
			await loadExtensionFromFactory(
				() => readPastNow(kind, view, kept),
				dir.path(),
				new EventBus(),
				runtime,
				"<inline-reloaded>",
			).catch(() => undefined);
			new ExtensionRunner([], runtime, dir.path(), opened.manager, new ModelRegistry(authStorage));
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.any(KIND_ERRORS[kind]) },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a hook built without the loader keeps its raw handler, and a failure it lets escape is lost to
	// the hook runner's error listeners.
	it.each(KINDS)("records a failure a hook's handler lets escape: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			const handler = async () => readPastNow(kind, view, kept);
			const hook: LoadedHook = {
				path: "<inline-hook>",
				resolvedPath: "<inline-hook>",
				handlers: new Map([["agent_start", [handler]]]),
				messageRenderers: new Map(),
				commands: new Map(),
				setSendMessageHandler: () => {},
				setAppendEntryHandler: () => {},
			};
			const runner = new HookRunner([hook], dir.path(), opened.manager, new ModelRegistry(authStorage));
			expect(isExtensionBound(hook.handlers.get("agent_start")![0])).toBe(true);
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

	// If this regresses, a callback a plugin assigned through the view, whose read fails, is lost to the manager's catch
	// that only logs it.
	it.each(KINDS)("records a failure a callback assigned through the view lets escape: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			view.onEntryAppended = () => readPastNow(kind, view, kept);
			opened.manager.appendCustomEntry("probe", {});
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("an extension did not catch"), error: expect.anything() },
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, a guard a plugin kept past its read records its ended-guard failure in the session's ledger
	// even when the plugin's own catch owns it, so the turn's end reports a failure the plugin handled.
	it("leaves an ended guard's failure a plugin catches to the plugin, and records one it lets escape", async () => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			expect(() => kept.assertOpen("a plugin's own read")).toThrow(HistoryGuardRevokedError);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([]);
			const runner = await pluginRunner(opened, pi => {
				pi.on("agent_start", () => kept.assertOpen("a plugin's handler"));
			});
			await runner.emit({ type: "agent_start" });
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([
				{
					work: expect.stringContaining("an extension did not catch"),
					error: expect.any(HistoryGuardRevokedError),
				},
			]);
		} finally {
			sink.restore();
			await opened.manager.close();
		}
	});

	// If this regresses, an async `pi.events` listener's ordinary rejection escapes the bus's catch as an unhandled
	// rejection, which ends a process that treats one as fatal, where any other listener's is logged.
	it(
		"leaves an event listener's ordinary rejection to the bus, which logs it",
		async () => {
			expect(await runProbe("extension-ordinary-rejection-probe.ts", "listener")).toEqual({
				logged: [{ message: "Event handler error", error: "Error: the extension's own failure" }],
				unhandled: [],
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);

	const PRESENCE = "presence-probe";

	/**
	 * What one function, watched once through each of `watches` on `bus`, hears while a listener comes and goes: with both
	 * watches, then after each of their unsubscribes, in `order`.
	 */
	function presenceLog(
		bus: EventBus,
		watches: readonly [EventBus["watchListeners"], EventBus["watchListeners"]],
		order: readonly [0 | 1, 0 | 1],
	): string[] {
		const log: string[] = [];
		const onChange = (present: boolean): void => {
			log.push(present ? "present" : "absent");
		};
		const unsubscribes = watches.map(watch => watch(PRESENCE, onChange));
		bus.on(PRESENCE, () => {})();
		for (const index of order) {
			unsubscribes[index]!();
			log.push(`unsubscribed ${index}`);
			bus.on(PRESENCE, () => {})();
		}
		return log;
	}

	/** The `pi.events` of one extension per entry of `runtimes`, each bound on `bus` under its runtime. */
	async function extensionBuses(bus: EventBus, runtimes: readonly ExtensionRuntime[]): Promise<EventBus[]> {
		const views: EventBus[] = [];
		for (const [index, runtime] of runtimes.entries()) {
			await loadExtensionFromFactory(
				pi => {
					views.push(pi.events);
				},
				dir.path(),
				bus,
				runtime,
				`<inline-watch-${index}>`,
			);
		}
		return views;
	}

	// If this regresses, a function watched twice through one extension's bus, or through two extensions that share the
	// bus and runtime (a shared helper's callback), is two watches: each change calls it twice, and the first
	// unsubscribe leaves the other watching, where the bus keeps one watch per function.
	it.each([
		["one extension's bus", "the first watch", 1, [0, 1]],
		["one extension's bus", "the second watch", 1, [1, 0]],
		["the buses of two extensions on one runtime", "the first watch", 2, [0, 1]],
		["the buses of two extensions on one runtime", "the second watch", 2, [1, 0]],
	] as const)(
		"watches a channel's listeners once per function through %s, unsubscribing %s first",
		async (_label, _first, apis, order) => {
			const raw = new EventBus();
			const onRaw = presenceLog(raw, [raw.watchListeners, raw.watchListeners], order);
			expect(onRaw).toEqual(["present", "absent", `unsubscribed ${order[0]}`, `unsubscribed ${order[1]}`]);
			const bus = new EventBus();
			const runtime = new ExtensionRuntime();
			const views = await extensionBuses(bus, apis === 1 ? [runtime] : [runtime, runtime]);
			expect(presenceLog(bus, [views[0]!.watchListeners, views[apis - 1]!.watchListeners], order)).toEqual(onRaw);
		},
	);

	// If this regresses, extensions under different runtimes share one watch of a function on their bus, and a failure
	// the function lets escape is recorded only by the runtime that watched it first.
	it("keeps the watches of extensions under different runtimes apart", async () => {
		const bus = new EventBus();
		const views = await extensionBuses(bus, [new ExtensionRuntime(), new ExtensionRuntime()]);
		expect(presenceLog(bus, [views[0]!.watchListeners, views[1]!.watchListeners], [0, 1])).toEqual([
			"present",
			"present",
			"absent",
			"absent",
			"unsubscribed 0",
			"present",
			"absent",
			"unsubscribed 1",
		]);
	});

	// If this regresses, the boundary swallows an extension function's ordinary rejection that core drops, which stayed
	// unhandled without the boundary, or one core awaits no longer rejects with the extension's error.
	it(
		"keeps an ordinary rejection core drops unhandled and one core awaits rejecting",
		async () => {
			expect(await runProbe("extension-ordinary-rejection-probe.ts", "bound")).toEqual({
				unhandled: ["the extension's error"],
				awaited: "the extension's error",
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);
});

describe("the process's sink for orphaned guard failures", () => {
	// If this regresses, a failure whose installed sink rejects (its host went away mid-delivery) reaches no sink, and
	// the dropped rejection is left unhandled.
	it.each(KINDS)(
		"hands a failure whose sink's promise rejects to the earlier sink: %s",
		async kind => {
			expect(await runProbe("history-sink-rejection-probe.ts", kind)).toEqual({
				earlierSinkTook: [true],
				unhandled: [],
			});
		},
		PROBE_TEST_TIMEOUT_MS,
	);
});
