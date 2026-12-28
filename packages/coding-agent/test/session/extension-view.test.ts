/**
 * Contract: an extension reads the session through the manager's extension view. A history-guard failure a view member
 * throws, a promise it answers rejects with, or a getter throws leaves the manager's ledger as it reaches the
 * extension, whose own catch owns it; the load's own reads (`loadHistory`) and core reads stay recorded. An inherited
 * member of the view or of a guard it hands out answers the view or the guard view, a listener handed through the view
 * is one function to the manager however often it is handed, and the view deletes only a key it added.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionContext, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { RegisteredToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	HistoryGuardRevokedError,
	type HistoryGuardFailure,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import {
	type HistoryGuard,
	type ReadonlySessionManager,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerSessionReducer, type SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS as KINDS,
	keepGuard,
	meetHistoryFailure as meet,
	type OpenedFromCut,
	openFromCut,
	readPastNow,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";
import { FullReadStorage } from "./resume-tail-fixture";

let dir: TempDir;
let file: string;
let authStorage: AuthStorage;

beforeAll(async () => {
	dir = TempDir.createSync("@omp-extension-view-");
	file = await writeSessionReadFromItsCut(dir.path());
	authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
});

afterAll(() => {
	authStorage.close();
	dir.remove();
});

/** The manager an extension's `ctx.sessionManager` is, from a runner over `manager`. */
function extensionManager(manager: SessionManager): ReadonlySessionManager {
	const runner = new ExtensionRunner([], new ExtensionRuntime(), dir.path(), manager, new ModelRegistry(authStorage));
	return runner.createContext().sessionManager;
}

/** Runs `body` on a manager opened from its cut, then flushes its ledger; answers what reached the process sink. */
async function onPartialResume(body: (opened: OpenedFromCut) => Promise<void> | void) {
	const sink = captureHistoryFailureSink();
	const opened = await openFromCut(file, dir.path());
	try {
		await body(opened);
		opened.manager.flushHistoryFailures();
		return sink.reports;
	} finally {
		await opened.manager.close();
		sink.restore();
	}
}

describe("the session manager's extension view", () => {
	// If this regresses, every plugin that answers a fence the way pi-shared's readHistory does (catch it, load the
	// older entries under a reason, read again) puts an error on the screen of a healthy resumed session.
	it("lets an extension answer a fence with its own load and read, reporting nothing, as a full open answers", async () => {
		let count = 0;
		const reports = await onPartialResume(async opened => {
			const sessionManager = extensionManager(opened.manager);
			try {
				count = sessionManager.getEntries().length;
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError) || sessionManager.isHistoryLoaded()) throw error;
				await sessionManager.loadHistory("a plugin's read of the whole transcript");
				count = sessionManager.getEntries().length;
			}
		});
		const full = await SessionManager.open(file, dir.path(), new FullReadStorage(), { suppressBreadcrumb: true });
		try {
			expect(count).toBe(full.getEntries().length);
		} finally {
			await full.close();
		}
		expect(reports).toEqual([]);
	});

	// If this regresses, a guard failure an async member rejects with stays in the ledger after the extension caught it.
	it.each(KINDS)("releases a %s an async member rejects with", async kind => {
		let failure: HistoryGuardFailure | undefined;
		const reports = await onPartialResume(async opened => {
			spyOn(opened.manager, "withHistoryAsync").mockImplementation(async () => {
				failure = meet(kind, opened);
				throw failure;
			});
			const view = opened.manager.extensionView();
			await expect(view.withHistoryAsync(async () => 0)).rejects.toBeInstanceOf(
				kind === "fence" ? SessionHistoryNotLoadedError : HistoryGuardRevokedError,
			);
		});
		expect(failure).toBeDefined();
		expect(reports).toEqual([]);
	});

	// If this regresses, a plugin read whose load of the older entries fails reaches nobody: the load's own reads are
	// core reads, so their failure stays recorded.
	it("sends the failure of the load a plugin's read asked for to the sink", async () => {
		let loadFailure: SessionHistoryNotLoadedError | undefined;
		const reports = await onPartialResume(async opened => {
			const sessionManager = extensionManager(opened.manager);
			spyOn(opened.manager, "loadHistory").mockImplementation(async () => {
				loadFailure = opened.manager.heldHistoryNotLoaded("read the entries before the cut");
				throw loadFailure;
			});
			try {
				sessionManager.getEntries();
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
				await expect(sessionManager.loadHistory("a plugin's read of the whole transcript")).rejects.toBe(
					loadFailure,
				);
			}
		});
		expect(reports).toEqual([{ work: expect.stringContaining("a read past the held entries"), error: loadFailure! }]);
	});

	// If this regresses, a core read of a plugin's reducer that the record refuses is released like a plugin's own read,
	// so a core catch that swallows it loses it.
	it("keeps a refused core read of a plugin's reducer recorded", async () => {
		const reducer: SessionReducer<number, number> = {
			id: "test.extension-view-core-read",
			version: 1,
			scope: "path",
			retains: "a count of every entry",
			init: () => 0,
			step: state => state + 1,
			read: state => state,
			validate: (state): state is number => typeof state === "number",
		};
		registerSessionReducer(reducer, { owner: "test-plugin" });
		let refused: unknown;
		const reports = await onPartialResume(opened => {
			try {
				opened.manager.readReducer(reducer);
			} catch (error) {
				refused = error;
			}
		});
		expect(refused).toBeInstanceOf(SessionHistoryNotLoadedError);
		expect(reports).toEqual([{ work: expect.any(String), error: refused as SessionHistoryNotLoadedError }]);
	});

	// If this regresses, a member added later, or a getter, hands an extension a failure the ledger still reports, or the
	// view answers one of the ledger's core-only members.
	it("releases a guard failure from every function and getter member but the load's own, and hides the ledger's", async () => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		const makeFence = opened.manager.heldHistoryNotLoaded.bind(opened.manager);
		const flush = opened.manager.flushHistoryFailures.bind(opened.manager);
		const view = opened.manager.extensionView();
		const members = new Map<string, PropertyDescriptor>();
		for (let proto: object | null = Object.getPrototypeOf(opened.manager); proto && proto !== Object.prototype;) {
			for (const name of Object.getOwnPropertyNames(proto)) {
				const descriptor = Object.getOwnPropertyDescriptor(proto, name)!;
				if (name !== "constructor" && !members.has(name)) members.set(name, descriptor);
			}
			proto = Object.getPrototypeOf(proto);
		}
		for (const name of Object.getOwnPropertyNames(opened.manager)) {
			members.set(name, Object.getOwnPropertyDescriptor(opened.manager, name)!);
		}
		const unreleased: string[] = [];
		const hidden: string[] = [];
		try {
			for (const [name, descriptor] of members) {
				const isGetter = descriptor.get !== undefined;
				if (!isGetter && typeof descriptor.value !== "function") continue;
				const fence = makeFence(`read ${name} through the extension view`);
				// A getter throws on its read, a function on its call: each throws the fence this member stands for.
				Object.defineProperty(
					opened.manager,
					name,
					isGetter
						? {
								configurable: true,
								get: () => {
									throw fence;
								},
							}
						: {
								configurable: true,
								writable: true,
								value: () => {
									throw fence;
								},
							},
				);
				let answered = true;
				try {
					const member = Reflect.get(view, name);
					answered = member !== undefined;
					if (answered && !isGetter) (member as () => unknown)();
				} catch (error) {
					expect(error).toBe(fence);
				} finally {
					delete (opened.manager as unknown as Record<string, unknown>)[name];
				}
				flush();
				if (!answered) hidden.push(name);
				else if (sink.reports.some(report => report.error === fence)) unreleased.push(name);
			}
		} finally {
			sink.restore();
			await opened.manager.close();
		}
		expect(unreleased).toEqual(["loadHistory"]);
		expect(hidden.sort()).toEqual([
			"appendCompactionBuilt",
			"flushHistoryFailures",
			"hasLoadedEntry",
			"heldHistoryNotLoaded",
			"readMaintenanceReducerWindow",
			"readReducerAsync",
			"recordExtensionHistoryFailure",
			"reportUndeliveredHistoryFailures",
			"withMaintenanceHistory",
			"withMaintenanceHistoryAsync",
		]);
	});

	// If this regresses, a member Object.prototype defines runs with the manager itself as its receiver, so it answers
	// the manager to the plugin or changes the manager past the view's traps.
	it("runs every member Object.prototype defines with the view as its receiver", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const view = opened.manager.extensionView();
			const shape = Object.getOwnPropertyNames(opened.manager);
			const leaked: string[] = [];
			for (const name of Object.getOwnPropertyNames(Object.prototype)) {
				if (name === "constructor" || name === "__proto__") continue;
				const member: unknown = Reflect.get(view, name);
				if (typeof member !== "function") continue;
				let answer: unknown;
				try {
					answer = Reflect.apply(member, view, [
						"probe",
						function (this: unknown) {
							return this;
						},
					]);
				} catch {
					continue;
				}
				if (answer === opened.manager) leaked.push(name);
			}
			expect(leaked).toEqual([]);
			expect(Object.getOwnPropertyNames(opened.manager)).toEqual(shape);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, `__defineGetter__` through the view installs a getter on the manager, which a later read runs
	// with the manager itself as `this`; or a prototype set through the view replaces the manager's.
	it("refuses a getter defined through an inherited member and a prototype set through it", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const view = opened.manager.extensionView() as SessionManager & {
				__defineGetter__(name: string, getter: () => unknown): void;
			};
			let saved: unknown;
			const probe = function (this: unknown) {
				saved = this;
				return 0;
			};
			expect(() => view.__defineGetter__("probe", probe)).toThrow(TypeError);
			void Reflect.get(view, "probe");
			expect(saved).toBeUndefined();
			expect(Object.hasOwn(opened.manager, "probe")).toBe(false);
			const replacement = Object.create(SessionManager.prototype, { probe: { get: probe } }) as object;
			expect(Reflect.setPrototypeOf(view, replacement)).toBe(false);
			expect(Reflect.set(view, "__proto__", replacement)).toBe(false);
			void Reflect.get(view, "probe");
			expect(saved).toBeUndefined();
			expect(Object.getPrototypeOf(opened.manager)).toBe(SessionManager.prototype);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a session hands extensions a new view at each call, so an extension's cached manager and the
	// next context's are different objects.
	it("is one object per manager", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			expect(opened.manager.extensionView()).toBe(opened.manager.extensionView());
			expect(extensionManager(opened.manager)).toBe(opened.manager.extensionView());
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, an extension that reads the class's history counters through `manager.constructor` gets a
	// wrapped function without them.
	it("answers the manager's class as its constructor", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			expect(opened.manager.extensionView().constructor).toBe(SessionManager);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, an extension unwraps the view through a member that answers its receiver, and a fence its own
	// catch answers through that manager is reported as an error.
	it("answers the view, never the manager itself, from a member that returns its receiver", async () => {
		const opened = await openFromCut(file, dir.path());
		try {
			const view = opened.manager.extensionView() as SessionManager & {
				readonly self: unknown;
				chain(): unknown;
				chainLater(): Promise<unknown>;
			};
			// No member of the class answers the manager itself, so these stand in for one (a chaining return). Held by
			// the manager, they are its members to the view, which reads and calls them on the manager itself.
			Object.defineProperties(opened.manager, {
				self: {
					configurable: true,
					get(this: unknown) {
						return this;
					},
				},
				chain: {
					configurable: true,
					value(this: unknown) {
						return this;
					},
				},
				chainLater: {
					configurable: true,
					async value(this: unknown) {
						return this;
					},
				},
			});
			expect(view.self).toBe(view);
			expect(view.chain()).toBe(view);
			expect(await view.chainLater()).toBe(view);
			expect(view.valueOf()).toBe(view);
			expect(Object.prototype.valueOf.call(view)).toBe(view);
		} finally {
			await opened.manager.close();
		}
	});

	// If this regresses, a plugin that unwraps its kept guard through `valueOf` reads on the guard itself, which records
	// an ended read's failure past the view, and the turn's end reports a failure the plugin's own catch handled.
	it.each(KINDS)("leaves a %s a plugin catches on what valueOf unwrapped to the plugin", async kind => {
		let kept: HistoryGuard | undefined;
		let unwrapped: HistoryGuard | undefined;
		const reports = await onPartialResume(async opened => {
			const view = opened.manager.extensionView();
			kept = await keepGuard(view);
			unwrapped = kept.valueOf() as HistoryGuard;
			expect(() => readPastNow(kind, view.valueOf() as SessionManager, unwrapped!)).toThrow(
				kind === "fence" ? SessionHistoryNotLoadedError : HistoryGuardRevokedError,
			);
		});
		expect(reports).toEqual([]);
		expect(unwrapped).toBe(kept);
	});

	// If this regresses, a listener a plugin registers twice through the view runs twice per change, and the unsubscribe
	// of one registration leaves it running, where the manager itself holds it once.
	it("holds a listener registered twice once, as the manager does, until either unsubscribe", async () => {
		const calls = async (manager: SessionManager): Promise<[number, number]> => {
			let called = 0;
			const listener = () => {
				called++;
			};
			const unsubscribe = manager.onSessionNameChanged(listener);
			manager.onSessionNameChanged(listener);
			await manager.setSessionName("first name", "user");
			const afterFirst = called;
			unsubscribe();
			await manager.setSessionName("second name", "user");
			return [afterFirst, called];
		};
		const raw = SessionManager.inMemory(dir.path());
		const viewed = SessionManager.inMemory(dir.path());
		try {
			expect(await calls(raw)).toEqual([1, 1]);
			expect(await calls(viewed.extensionView())).toEqual([1, 1]);
		} finally {
			await raw.close();
			await viewed.close();
		}
	});

	// If this regresses, a plugin cannot remove a key it added through the view, or removes a member of the manager's,
	// which core then finds missing.
	it("deletes a key the view added and refuses to delete the manager's own", async () => {
		const manager = SessionManager.inMemory(dir.path());
		try {
			const view = manager.extensionView() as SessionManager & { pluginNote?: string };
			view.pluginNote = "kept by a plugin";
			expect(Reflect.deleteProperty(view, "pluginNote")).toBe(true);
			expect(Object.hasOwn(manager, "pluginNote")).toBe(false);
			expect(Reflect.deleteProperty(view, "onEntryAppended")).toBe(false);
			expect(Object.hasOwn(manager, "onEntryAppended")).toBe(true);
			expect(Reflect.deleteProperty(view, "getEntries")).toBe(false);
			expect(typeof manager.getEntries).toBe("function");
		} finally {
			await manager.close();
		}
	});

	// If this regresses, autoresearch's reads leave the ledger like a plugin's, so a fence its catch swallows reaches
	// nobody; or a plugin's handout holds the manager itself, so a fence its catch answers is still reported.
	it("hands omp's built-in extensions the manager itself and every other extension the view", async () => {
		const manager = SessionManager.inMemory(dir.path());
		const runtime = new ExtensionRuntime();
		const seen: Array<[string, string, ReadonlySessionManager]> = [];
		const factory =
			(name: string): ExtensionFactory =>
			pi => {
				const record = (route: string, ctx: ExtensionContext): void => {
					seen.push([name, route, ctx.sessionManager]);
				};
				pi.on("session_start", (_event, ctx) => record("event", ctx));
				pi.registerCommand(`${name}-command`, { handler: async (_args, ctx) => record("command", ctx) });
				pi.registerShortcut(name === "builtin" ? "ctrl+alt+b" : "ctrl+alt+p", {
					handler: ctx => record("shortcut", ctx),
				});
				pi.registerTool({
					name: `${name}_tool`,
					label: `${name}_tool`,
					description: "Records its context",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, _onUpdate, ctx) => {
						record("tool", ctx);
						return { content: [{ type: "text", text: "ok" }], details: {} };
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
		try {
			await runner.emit({ type: "session_start" });
			for (const name of ["builtin", "plugin"]) {
				const command = runner.getCommand(`${name}-command`)!;
				await command.handler("", runner.createCommandContext(command));
				const tool = runner.getRegisteredTool(`${name}_tool`)!;
				await new RegisteredToolAdapter(tool, runner).execute("call", {});
			}
			for (const shortcut of runner.getShortcuts().values())
				await shortcut.handler(runner.createCommandContext(shortcut));
			const view = manager.extensionView();
			const holds = (name: string) =>
				seen
					.filter(([owner]) => owner === name)
					.map(([, route, held]) => [route, held === manager ? "manager" : held === view ? "view" : "other"])
					.sort();
			const routes = (held: string) => ["command", "event", "shortcut", "tool"].map(route => [route, held]);
			expect(holds("builtin")).toEqual(routes("manager"));
			expect(holds("plugin")).toEqual(routes("view"));
		} finally {
			await manager.close();
		}
	});
});
