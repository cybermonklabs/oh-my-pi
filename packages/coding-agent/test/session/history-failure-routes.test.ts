/**
 * Contract: a history-guard failure counts as reported only once its route delivered it, and none is lost:
 * - a guard failure extension code lets escape into a core catch (an event handler, a tool) is recorded again;
 * - every function extension code hands to core is wrapped once at the boundary, which records a guard failure it lets
 *   escape whenever it settles: after a handler's timeout, after a dialog closed, from a component a factory made, from
 *   a hook's handler and from a callback assigned through the view;
 * - a guard an extension keeps past its callback throws to the extension, whose catch owns the failure;
 * - the extension view answers itself for a member, a clone or an assigned callback, and hides the ledger's members;
 * - a plugin's `newSession` setup reads the new session through the view, a built-in's through the manager itself;
 * - a failure a result carries waits for the result's delivery, also through the owner's close;
 * - an RPC writer that failed, or fails during the write, delivers nothing, and the earlier sink takes the failure;
 * - a Hindsight auto-retain whose turn count fails neither rejects nor loses its fence.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import { Type } from "@oh-my-pi/omptype/typebox";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isExtensionBound } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/boundary";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	testSetExtensionHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { LoadedHook } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/loader";
import { HookRunner } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/runner";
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
	HistoryGuardRevokedError,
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
	keepGuard,
	meetHistoryFailure as meet,
	type OpenedFromCut,
	openFromCut,
	readPastNow,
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
				"withMaintenanceHistory",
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
});
