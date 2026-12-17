/**
 * Regression tests for issue #8246: session-owned headless tabs outlive their
 * purpose and burn CPU/GPU (unthrottled rAF + SwiftShader) until session
 * dispose. The settle machinery under test:
 *
 * - `freezeTabsForOwner` pauses rAF/timers via `Page.setWebLifecycleState`
 *   while keeping renderer/worker/DOM state for millisecond resume;
 * - `releaseIdleTabsForOwner` closes tabs idle past the timeout as the
 *   memory backstop;
 * - reuse/run refresh `lastActivityAt` and resume frozen tabs.
 *
 * Scope contract (the thing that must never regress): settle touches ONLY
 * OMP-launched headless worker tabs of the owning session that did not opt
 * out with `persist`. Relay/connected/spawned tabs drive the user's own
 * pages, cmux is a different backend with no CDP lifecycle, and other
 * sessions' tabs belong to their owners.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CmuxKind } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/rpc";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import * as inProcessRun from "@oh-my-pi/pi-coding-agent/tools/browser/in-process-run";
import { acquireBrowser, holdBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { BrowserHandle } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	cancelIdleCloseForOwner,
	earliestIdleCloseInMs,
	ensureSpawnedKilledForTest,
	freezeTabsAtSettle,
	freezeTabsForOwner,
	getTabsMapForTest,
	hasIdleCloseTimerForTest,
	isIdleCloseCandidate,
	releaseIdleTabsForOwner,
	releaseTab,
	releaseTabsForOwner,
	runInTab,
	setAfterInProcessImportForTest,
	setTabFrozenForTest,
	setTargetLookupTimeoutForTest,
	unfreezeTabSessionForTest,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { PendingRun, TabSession } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { chromiumAvailable } from "./chromium-probe";
import { Connection } from "puppeteer-core";
import type { CDPSession, ConnectionTransport } from "puppeteer-core";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
function makeKind(socketSuffix: string): CmuxKind {
	return { kind: "cmux", socketPath: `/tmp/omp-test-${socketSuffix}.sock`, surface: `surface-${socketSuffix}` };
}

function makeSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
	} as unknown as ToolSession;
}

let mockSurfaceSeq = 0;

function mockCmuxSocket(): void {
	spyOn(CmuxSocketClient.prototype, "connect").mockResolvedValue(undefined);
	spyOn(CmuxSocketClient.prototype, "close").mockImplementation(() => undefined);
	spyOn(CmuxSocketClient.prototype, "request").mockImplementation(
		async (method: string): Promise<Record<string, unknown>> => {
			if (method === "browser.open_split") {
				mockSurfaceSeq++;
				return { surface_id: `surface-mock-${mockSurfaceSeq}`, url: "about:blank" };
			}
			if (method === "browser.url.get") return { url: "about:blank" };
			if (method === "browser.snapshot") return { page: { html: "" } };
			if (method === "browser.geometry") return {};
			if (method === "browser.eval") return { value: "" };
			return {};
		},
	);
}

async function drainAllTabs(): Promise<void> {
	// oxlint-disable-next-line unicorn/no-useless-spread -- releasing tabs mutates the map
	for (const name of [...getTabsMapForTest().keys()]) {
		await releaseTab(name, { kill: false }).catch(() => undefined);
	}
}

interface CdpCall {
	method: string;
	params?: unknown;
}

/** Minimal worker-tab double: `_targetId` hits the fast path in target lookup. */
function makeStubTab(overrides: Record<string, unknown> = {}): { tab: TabSession; calls: CdpCall[]; target: object } {
	const calls: CdpCall[] = [];
	const session = {
		send: async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
			calls.push({ method, params });
			return {};
		},
		detach: async (): Promise<void> => undefined,
		// A live renderer: Chromium never reports it crashed.
		once: (): void => undefined,
		off: (): void => undefined,
	};
	const target = {
		_targetId: "stub-target-1",
		createCDPSession: async () => session,
	};
	const tab = {
		name: "stub-tab",
		browser: { browser: { targets: () => [target] } },
		targetId: "stub-target-1",
		backend: "worker",
		state: "alive",
		info: {},
		pending: new Map(),
		kindTag: "headless",
		ownsPage: true,
		ownerSessionId: "session-stub",
		persist: false,
		lastActivityAt: Date.now(),
		frozen: false,
		...overrides,
	} as unknown as TabSession;
	return { tab, calls, target };
}

/** A CDP error as Puppeteer raises it for a protocol reply: the reply's own text in `originalMessage`. */
function protocolError(method: string, reply: string): Error {
	return Object.assign(new Error(`Protocol error (${method}): ${reply}`), { originalMessage: reply });
}

/** Chromium's reply to `Target.getTargetInfo` for a target it does not have (target_handler.cc, kTargetNotFound). */
const NO_SUCH_TARGET = "No target with given id found";

/** Let every callback that is ready run, so a test can tell what work started in the background. */
async function drainCallbacks(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		const turn = Promise.withResolvers<void>();
		setImmediate(() => turn.resolve());
		await turn.promise;
	}
}

/**
 * A browser whose Chromium no longer has the tab's target: nothing listed, and `Target.getTargetInfo` answered with
 * Chromium's own reply for an unknown target. `waits()` counts waits for the target to be listed, which a target
 * Chromium has confirmed gone never is.
 */
function goneTargetBrowser(): { browser: Record<string, unknown>; waits: () => number } {
	let waits = 0;
	return {
		browser: {
			targets: () => [],
			target: () => ({
				createCDPSession: async () => ({
					send: async (method: string) => {
						throw protocolError(method, NO_SUCH_TARGET);
					},
					detach: async (): Promise<void> => undefined,
				}),
			}),
			waitForTarget: async () => {
				waits++;
				throw new Error("waited for a target Chromium no longer has");
			},
		},
		waits: () => waits,
	};
}

/** What a probe of Chromium answers when it still has the tab's target. */
const TARGET_EXISTS = { targetInfo: { targetId: "stub-target-1", type: "page", url: "about:blank" } };

/** A promise that never settles: a CDP reply that never arrives. */
const NO_ANSWER = (): Promise<never> => Promise.withResolvers<never>().promise;

/**
 * A browser whose connection lists the tab's target only once `expose()` is called, as the supervisor's connection
 * lists a page the tab worker created on its own connection. `attach` answers the opening of the lookup's
 * browser-level session, `probe` its `Target.getTargetInfo` and `detach` its detach; `probed` settles when the probe
 * is sent, `detached` when the session is detached, `waitStarted` when the lookup starts waiting for the target to be
 * listed. `commands()` lists the commands sent on the session and `waits()` counts the waits. The wait honours the
 * caller's `signal`, as Puppeteer's does.
 */
function lateTargetBrowser(
	target: object,
	opts: { attach?: () => Promise<void>; probe?: () => Promise<unknown>; detach?: () => Promise<void> } = {},
): {
	browser: TabSession["browser"];
	probed: Promise<void>;
	detached: Promise<void>;
	waitStarted: Promise<void>;
	expose: () => void;
	commands: () => string[];
	waits: () => number;
} {
	let exposed = false;
	let waits = 0;
	const commands: string[] = [];
	const probed = Promise.withResolvers<void>();
	const detached = Promise.withResolvers<void>();
	const waitStarted = Promise.withResolvers<void>();
	const exposedTargets = Promise.withResolvers<void>();
	const probe = opts.probe ?? (async () => TARGET_EXISTS);
	const browser = {
		browser: {
			targets: () => (exposed ? [target] : []),
			target: () => ({
				createCDPSession: async () => {
					await opts.attach?.();
					return {
						send: async (method: string, params?: { targetId?: string }) => {
							commands.push(method);
							if (method !== "Target.getTargetInfo" || params?.targetId !== "stub-target-1")
								throw new Error(`unexpected ${method}`);
							probed.resolve();
							return await probe();
						},
						detach: async (): Promise<void> => {
							detached.resolve();
							await opts.detach?.();
						},
					};
				},
			}),
			waitForTarget: async (
				predicate: (candidate: unknown) => Promise<boolean> | boolean,
				options?: { signal?: AbortSignal },
			) => {
				waits++;
				waitStarted.resolve();
				const listed = Promise.withResolvers<void>();
				options?.signal?.addEventListener("abort", () => listed.reject(options.signal?.reason), { once: true });
				void exposedTargets.promise.then(() => listed.resolve());
				await listed.promise;
				if (!(await predicate(target))) throw new Error("predicate rejected the exposed target");
				return target;
			},
		},
	} as unknown as TabSession["browser"];
	return {
		browser,
		probed: probed.promise,
		detached: detached.promise,
		waitStarted: waitStarted.promise,
		expose: () => {
			exposed = true;
			exposedTargets.resolve();
		},
		commands: () => [...commands],
		waits: () => waits,
	};
}

/**
 * A tab whose page this connection lists, and whose `holdOn` step waits for `release()`: "attach" (opening a session
 * on the page) or a CDP method sent on that session (its first send only). `reached` settles when the held step
 * starts; `detached` when a session on the page is detached, unless `detach: "never"` keeps every detach unanswered.
 */
function holdingTab(
	holdOn: string,
	overrides: Record<string, unknown> = {},
	opts: { detach?: "never" } = {},
): { tab: TabSession; calls: CdpCall[]; reached: Promise<void>; release: () => void; detached: Promise<void> } {
	const calls: CdpCall[] = [];
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const detached = Promise.withResolvers<void>();
	let held = false;
	const hold = async (step: string): Promise<void> => {
		if (step !== holdOn || held) return;
		held = true;
		reached.resolve();
		await released.promise;
	};
	const session = {
		send: async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
			calls.push({ method, params });
			await hold(method);
			return {};
		},
		detach: async (): Promise<void> => {
			if (opts.detach === "never") return await NO_ANSWER();
			detached.resolve();
		},
		// A live renderer: Chromium never reports it crashed.
		once: (): void => undefined,
		off: (): void => undefined,
	};
	const target = {
		_targetId: "stub-target-1",
		createCDPSession: async () => {
			await hold("attach");
			return session;
		},
	};
	const { tab } = makeStubTab({ browser: { browser: { targets: () => [target] } }, ...overrides });
	return { tab, calls, reached: reached.promise, release: () => released.resolve(), detached: detached.promise };
}

/**
 * What a scripted page answers to one `Page.setWebLifecycleState`: at once, a refusal, only on `release(n)`, or a send
 * that throws synchronously, as Puppeteer's callback registry does with a transport error.
 */
type LifecycleReply = "ok" | "refuse" | "hold" | "throw";

/**
 * A tab whose page answers its `Page.setWebLifecycleState` commands in the order `script` gives (later ones "ok").
 * `sent(n)` settles when the n-th lifecycle command (0-based) is sent; `release(n)` answers a held one, and
 * `releaseRefused(n)` refuses it. `lifecycle()` lists the states sent, in order. `abortOnSession.controller` is
 * aborted `depth` callbacks after the opening of session `session` (0-based, default 0) resolves, so the cancel lands
 * somewhere between that opening and the commands that follow it; `callsAtAbort()` gives how many commands were sent
 * before it, and throws when no cancel fired. `refuseAttach` lists the sessions whose opening is refused; `opens()`
 * counts the sessions asked for. `throwOn` lists other methods whose send throws synchronously.
 */
function scriptedTab(
	script: LifecycleReply[],
	overrides: Record<string, unknown> = {},
	opts: {
		abortOnSession?: { controller: AbortController; depth: number; session?: number };
		refuseAttach?: number[];
		throwOn?: string[];
	} = {},
): {
	tab: TabSession;
	calls: CdpCall[];
	lifecycle: () => string[];
	sent: (n: number) => Promise<void>;
	release: (n: number) => void;
	releaseRefused: (n: number) => void;
	callsAtAbort: () => number;
	opens: () => number;
} {
	const calls: CdpCall[] = [];
	const sentAt = new Map<number, PromiseWithResolvers<void>>();
	const heldAt = new Map<number, PromiseWithResolvers<void>>();
	const slot = (map: Map<number, PromiseWithResolvers<void>>, n: number) => {
		let entry = map.get(n);
		if (!entry) {
			entry = Promise.withResolvers<void>();
			map.set(n, entry);
		}
		return entry;
	};
	let lifecycleSends = 0;
	let callsAtAbort: number | undefined;
	let opens = 0;
	const session = {
		send: (method: string, params?: unknown): Promise<Record<string, unknown>> => {
			calls.push({ method, params });
			if (opts.throwOn?.includes(method)) throw new Error(`${method} failed to send`);
			if (method !== "Page.setWebLifecycleState") return Promise.resolve({});
			const n = lifecycleSends++;
			slot(sentAt, n).resolve();
			const reply = script[n] ?? "ok";
			if (reply === "throw") throw new Error(`lifecycle command ${n} failed to send`);
			if (reply === "refuse") return Promise.reject(new Error(`lifecycle command ${n} refused`));
			if (reply === "hold") return slot(heldAt, n).promise.then(() => ({}));
			return Promise.resolve({});
		},
		detach: async (): Promise<void> => undefined,
		// A live renderer: Chromium never reports it crashed.
		once: (): void => undefined,
		off: (): void => undefined,
	};
	const target = {
		_targetId: "stub-target-1",
		createCDPSession: () => {
			const n = opens++;
			if (opts.refuseAttach?.includes(n)) return Promise.reject(new Error(`session ${n} refused to attach`));
			const opened = Promise.resolve(session);
			const abort = opts.abortOnSession;
			if (abort && n === (abort.session ?? 0)) {
				let chain: Promise<unknown> = opened;
				for (let i = 0; i < abort.depth; i++) chain = chain.then(() => undefined);
				void chain.then(() => {
					if (abort.controller.signal.aborted) return;
					callsAtAbort = calls.length;
					abort.controller.abort(new Error("cancelled as the session opened"));
				});
			}
			return opened;
		},
	};
	const { tab } = makeStubTab({ browser: { browser: { targets: () => [target] } }, ...overrides });
	return {
		tab,
		calls,
		lifecycle: () =>
			calls
				.filter(call => call.method === "Page.setWebLifecycleState")
				.map(call => (call.params as { state: string }).state),
		sent: n => slot(sentAt, n).promise,
		release: n => slot(heldAt, n).resolve(),
		releaseRefused: n => slot(heldAt, n).reject(new Error(`lifecycle command ${n} refused`)),
		callsAtAbort: () => {
			if (callsAtAbort === undefined) throw new Error("no cancel fired: no session opened");
			return callsAtAbort;
		},
		opens: () => opens,
	};
}

/** What a real-registry page does with one `Page.setWebLifecycleState`. */
type RealLifecycleReply = "ok" | "refuse" | "lost";

/**
 * A tab whose CDP sessions are Puppeteer's own (its `Connection`, `CDPSession` and callback registry) over a scripted
 * transport; every attach makes a new session. The page answers the n-th `Page.setWebLifecycleState`, across sessions,
 * as `script[n]` says (later ones "ok"): "ok" applies it and replies; "refuse" replies with Chromium's error and
 * applies nothing; "lost" applies it and then detaches the session without replying, so Puppeteer rejects the pending
 * command with its `TargetCloseError`. `applied()` lists the states the page applied, `sent()` counts the lifecycle
 * commands that reached it, `opens()` the sessions attached. `onLifecycle(n, tab)` runs as the n-th lifecycle command
 * arrives, `onAttach(n, tab)` as the n-th session attaches. `detachOnAttach` detaches every new session at once, so a
 * command on it is never sent.
 */
function realRegistryTab(
	script: RealLifecycleReply[],
	overrides: Record<string, unknown> = {},
	opts: {
		detachOnAttach?: boolean;
		onLifecycle?: (n: number, tab: TabSession) => void;
		onAttach?: (n: number, tab: TabSession) => void;
	} = {},
): { tab: TabSession; applied: () => string[]; sent: () => number; opens: () => number } {
	const applied: string[] = [];
	let lifecycleSends = 0;
	let opens = 0;
	const transport: ConnectionTransport = {
		send: (message: string): void => {
			const command = JSON.parse(message) as {
				id: number;
				method: string;
				params?: { state?: string; sessionId?: string };
				sessionId?: string;
			};
			queueMicrotask(() => answer(command));
		},
		close: (): void => undefined,
	};
	const connection = new Connection("ws://scripted", transport, 0);
	const deliver = (message: object): void => transport.onmessage?.(JSON.stringify(message));
	const answer = (command: {
		id: number;
		method: string;
		params?: { state?: string; sessionId?: string };
		sessionId?: string;
	}): void => {
		const { id, method, sessionId } = command;
		if (!sessionId) {
			deliver({ id, result: {} });
			if (method === "Target.detachFromTarget" && command.params?.sessionId) {
				deliver({ method: "Target.detachedFromTarget", params: { sessionId: command.params.sessionId } });
			}
			return;
		}
		if (method !== "Page.setWebLifecycleState") {
			deliver({ id, sessionId, result: {} });
			return;
		}
		const n = lifecycleSends++;
		opts.onLifecycle?.(n, tab);
		const reply = script[n] ?? "ok";
		if (reply === "refuse") {
			deliver({ id, sessionId, error: { code: -32000, message: "Lifecycle state change not allowed" } });
			return;
		}
		applied.push(command.params?.state ?? "");
		if (reply === "ok") deliver({ id, sessionId, result: {} });
		else deliver({ method: "Target.detachedFromTarget", params: { sessionId } });
	};
	const target = {
		_targetId: "stub-target-1",
		createCDPSession: async (): Promise<CDPSession> => {
			const n = opens++;
			const sessionId = `scripted-session-${n}`;
			opts.onAttach?.(n, tab);
			deliver({
				method: "Target.attachedToTarget",
				params: {
					sessionId,
					targetInfo: { targetId: "stub-target-1", type: "page", title: "", url: "about:blank", attached: true },
					waitingForDebugger: false,
				},
			});
			const session = connection.session(sessionId);
			if (!session) throw new Error(`session ${sessionId} did not attach`);
			if (opts.detachOnAttach) deliver({ method: "Target.detachedFromTarget", params: { sessionId } });
			return session;
		},
	};
	const { tab } = makeStubTab({ browser: { browser: { targets: () => [target] } }, ...overrides });
	return { tab, applied: () => [...applied], sent: () => lifecycleSends, opens: () => opens };
}

/** Whether `promise` has settled by the time every ready callback ran. */
async function settledYet(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	await drainCallbacks();
	return settled;
}

/**
 * Run `fn` with the target lookup bounded at `ms`. The bound is the behaviour under test: these cases need it to end
 * within the test, so they shorten it instead of waiting out the 5 s production bound.
 */
async function withLookupBound<T>(ms: number, fn: () => Promise<T>): Promise<T> {
	setTargetLookupTimeoutForTest(ms);
	try {
		return await fn();
	} finally {
		setTargetLookupTimeoutForTest(undefined);
	}
}

describe("browser settle — lifecycle freeze via CDP", () => {
	it("freezes a managed headless tab and resumes it", async () => {
		const { tab, calls } = makeStubTab();

		expect(await setTabFrozenForTest(tab, true)).toBe(true);
		expect(tab.frozen).toBe(true);
		expect(calls.map(call => call.method)).toEqual(["Page.enable", "Page.setWebLifecycleState"]);
		expect(calls[1]?.params).toEqual({ state: "frozen" });

		expect(await setTabFrozenForTest(tab, false)).toBe(true);
		expect(tab.frozen).toBe(false);
		expect(calls.at(-1)).toEqual({ method: "Page.setWebLifecycleState", params: { state: "active" } });
	});

	it("a repeated transition without state change issues no CDP call", async () => {
		const { tab, calls } = makeStubTab();
		expect(await setTabFrozenForTest(tab, true)).toBe(true);
		const sendCount = calls.length;

		expect(await setTabFrozenForTest(tab, true)).toBe(false);
		expect(calls.length).toBe(sendCount);
	});

	it("never touches tabs outside the settle scope", async () => {
		const cases: Array<{ label: string; overrides: Record<string, unknown> }> = [
			{ label: "relay", overrides: { kindTag: "relay" } },
			{ label: "connected", overrides: { kindTag: "connected" } },
			{ label: "spawned", overrides: { kindTag: "spawned" } },
			{ label: "cmux backend", overrides: { backend: "cmux", kindTag: "cmux" } },
			{ label: "persist opt-out", overrides: { persist: true } },
			{ label: "dead tab", overrides: { state: "dead" } },
			{ label: "in-flight run", overrides: { pending: new Map([["run-1", {}]]) } },
		];
		for (const { label, overrides } of cases) {
			const { tab, calls } = makeStubTab(overrides);
			expect(await setTabFrozenForTest(tab, true), label).toBe(false);
			expect(tab.frozen, label).toBe(false);
			expect(calls.length, label).toBe(0);
		}
	});

	it("leaves the tab unfrozen when its target is gone, without waiting for it", async () => {
		const gone = goneTargetBrowser();
		const { tab, calls } = makeStubTab({ browser: { browser: gone.browser } });
		expect(await setTabFrozenForTest(tab, true)).toBe(false);
		expect(tab.frozen).toBe(false);
		expect(calls.length).toBe(0);
		expect(gone.waits()).toBe(0);
	});

	it("freezes a tab whose page this connection exposes only after the tab worker reported it", async () => {
		// The tab worker creates the page over its own connection; the supervisor's connection hears the attach on
		// its own socket and may not list the page yet when a settle runs right after the open.
		const { tab, calls, target } = makeStubTab();
		const late = lateTargetBrowser(target);
		tab.browser = late.browser;

		const freezing = setTabFrozenForTest(tab, true);
		// The page is listed only after the lookup has started waiting for it: a lookup that just scans once more
		// settles first and fails the freeze.
		await Promise.race([late.waitStarted, freezing]);
		late.expose();
		expect(await freezing).toBe(true);
		expect(tab.frozen).toBe(true);
		expect(calls.map(call => call.method)).toEqual(["Page.enable", "Page.setWebLifecycleState"]);
	});

	it("sends no freeze to a tab whose run registered while the lookup waited for its page", async () => {
		const { tab, calls, target } = makeStubTab();
		const late = lateTargetBrowser(target);
		tab.browser = late.browser;

		const freezing = setTabFrozenForTest(tab, true);
		await Promise.race([late.waitStarted, freezing]);
		tab.pending.set("run-1", {} as unknown as PendingRun);
		late.expose();
		expect(await freezing).toBe(false);
		expect(tab.frozen).toBe(false);
		expect(calls.filter(call => call.method === "Page.setWebLifecycleState")).toEqual([]);
	});

	it("leaves the tab unfrozen when Chromium does not say whether its target exists", async () => {
		const { tab, calls, target } = makeStubTab();
		tab.browser = lateTargetBrowser(target, {
			probe: async () => {
				throw new Error("Target.getTargetInfo timed out. Increase the 'protocolTimeout' setting");
			},
		}).browser;
		expect(await setTabFrozenForTest(tab, true)).toBe(false);
		expect(tab.frozen).toBe(false);
		expect(calls.length).toBe(0);
	});

	it("ends the target lookup at its bound, a probe and a detach that never answer included", async () => {
		const { tab, calls, target } = makeStubTab();
		await withLookupBound(50, async () => {
			tab.browser = lateTargetBrowser(target, { probe: NO_ANSWER }).browser;
			expect(await setTabFrozenForTest(tab, true)).toBe(false);
			// Chromium says the target exists, but this connection never lists it and the probe's detach never answers.
			tab.browser = lateTargetBrowser(target, { detach: NO_ANSWER }).browser;
			expect(await setTabFrozenForTest(tab, true)).toBe(false);
		});
		expect(tab.frozen).toBe(false);
		expect(calls.length).toBe(0);
	}, 5_000);

	it("sends no probe and starts no wait once the lookup's bound has passed, when the session opens late", async () => {
		const { tab, calls, target } = makeStubTab();
		const attached = Promise.withResolvers<void>();
		const late = lateTargetBrowser(target, { attach: () => attached.promise });
		tab.browser = late.browser;
		await withLookupBound(50, async () => {
			expect(await setTabFrozenForTest(tab, true)).toBe(false);
		});
		attached.resolve();
		await late.detached;
		await drainCallbacks();
		expect(late.commands()).toEqual([]);
		expect(late.waits()).toBe(0);
		expect(calls.length).toBe(0);
	}, 5_000);

	it("gives up the existence probe at the lookup's bound and detaches its session without waiting for the answer", async () => {
		const { tab, calls, target } = makeStubTab();
		const late = lateTargetBrowser(target, { probe: NO_ANSWER });
		tab.browser = late.browser;
		await withLookupBound(50, async () => {
			expect(await setTabFrozenForTest(tab, true)).toBe(false);
		});
		// Chromium never answers the probe; its session is detached all the same.
		expect(await settledYet(late.detached)).toBe(true);
		expect(late.waits()).toBe(0);
		expect(calls.length).toBe(0);
	}, 5_000);

	it("starts no wait once the lookup's bound has passed, when Chromium's answer comes late", async () => {
		const { tab, calls, target } = makeStubTab();
		const answered = Promise.withResolvers<void>();
		const late = lateTargetBrowser(target, {
			probe: async () => {
				await answered.promise;
				return TARGET_EXISTS;
			},
		});
		tab.browser = late.browser;
		await withLookupBound(50, async () => {
			expect(await setTabFrozenForTest(tab, true)).toBe(false);
		});
		answered.resolve();
		await late.detached;
		await drainCallbacks();
		expect(late.waits()).toBe(0);
		expect(calls.length).toBe(0);
	}, 5_000);

	it("takes only Chromium's own no-such-target reply for a closed page", async () => {
		// An error that merely quotes the reply is no answer: the freeze is skipped and nothing proceeds as if gone.
		const { tab, target } = makeStubTab({ frozen: true });
		tab.browser = lateTargetBrowser(target, {
			probe: async () => {
				throw protocolError("Target.getTargetInfo", `Internal error while reading "${NO_SUCH_TARGET}"`);
			},
		}).browser;
		expect(await unfreezeTabSessionForTest(tab)).toBe(false);
		expect(tab.frozen).toBe(true);
		tab.browser = lateTargetBrowser(target, {
			probe: async () => {
				throw new Error(`Protocol error (Target.getTargetInfo): ${NO_SUCH_TARGET}`);
			},
		}).browser;
		expect(await unfreezeTabSessionForTest(tab)).toBe(false);
		expect(tab.frozen).toBe(true);
	});

	it("stops a freeze cancelled while its session on the page opens, and closes that session unused", async () => {
		const held = holdingTab("attach");
		const controller = new AbortController();
		const freezing = setTabFrozenForTest(held.tab, true, controller.signal);
		await held.reached;
		controller.abort(new Error("settle gave up"));
		expect(await freezing).toBe(false);
		held.release();
		await held.detached;
		expect(held.calls).toEqual([]);
		expect(held.tab.frozen).toBe(false);
	}, 5_000);

	it("sends no freeze when its caller cancels during Page.enable", async () => {
		const held = holdingTab("Page.enable");
		const controller = new AbortController();
		const freezing = setTabFrozenForTest(held.tab, true, controller.signal);
		await held.reached;
		controller.abort(new Error("settle gave up"));
		expect(await freezing).toBe(false);
		held.release();
		await drainCallbacks();
		expect(held.calls.map(call => call.method)).toEqual(["Page.enable"]);
		expect(held.tab.frozen).toBe(false);
	}, 5_000);

	it("undoes a freeze that Chromium applies after its caller gave up", async () => {
		const held = holdingTab("Page.setWebLifecycleState");
		const controller = new AbortController();
		const freezing = setTabFrozenForTest(held.tab, true, controller.signal);
		await held.reached;
		controller.abort(new Error("settle gave up"));
		expect(await freezing).toBe(false);
		held.release();
		await held.detached;
		expect(held.calls.filter(call => call.method === "Page.setWebLifecycleState").map(call => call.params)).toEqual([
			{ state: "frozen" },
			{ state: "active" },
		]);
		expect(held.tab.frozen).toBe(false);
	}, 5_000);

	it("does not wait for its session's detach", async () => {
		const held = holdingTab("none", {}, { detach: "never" });
		expect(await setTabFrozenForTest(held.tab, true)).toBe(true);
		expect(held.tab.frozen).toBe(true);
	}, 5_000);

	it("leaves the tab unfrozen when the protocol call fails", async () => {
		const { tab, calls } = makeStubTab({
			browser: {
				browser: {
					targets: () => [
						{
							_targetId: "stub-target-1",
							createCDPSession: async () => {
								throw new Error("target crashed");
							},
						},
					],
				},
			},
		});
		expect(await setTabFrozenForTest(tab, true)).toBe(false);
		expect(tab.frozen).toBe(false);
		expect(calls.length).toBe(0);
	});
	describe("browser settle — freeze vs run race", () => {
		it("a run that registers mid-transition forces the freeze to undo itself", async () => {
			const calls: CdpCall[] = [];
			const frozenStarted = Promise.withResolvers<void>();
			const releaseFrozenSend = Promise.withResolvers<void>();
			let lifecycleSends = 0;
			const session = {
				send: async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
					calls.push({ method, params });
					if (method === "Page.setWebLifecycleState" && lifecycleSends++ === 0) {
						frozenStarted.resolve();
						await releaseFrozenSend.promise;
					}
					return {};
				},
				detach: async (): Promise<void> => undefined,
			};
			const { tab } = makeStubTab({
				browser: {
					browser: { targets: () => [{ _targetId: "stub-target-1", createCDPSession: async () => session }] },
				},
			});

			const freeze = setTabFrozenForTest(tab, true);
			await frozenStarted.promise;
			// The run path registers `pending` before driving the page; the
			// freeze observes it at completion and must back out.
			const inFlight = {} as unknown as PendingRun;
			tab.pending.set("run-1", inFlight);
			releaseFrozenSend.resolve();

			expect(await freeze).toBe(false);
			expect(tab.frozen).toBe(false);
			expect(calls.map(call => call.method)).toEqual([
				"Page.enable",
				"Page.setWebLifecycleState",
				"Page.setWebLifecycleState",
			]);
			expect(calls.at(-1)?.params).toEqual({ state: "active" });
		});

		it("backs out when the tab opts out mid-transition", async () => {
			const calls: CdpCall[] = [];
			const frozenStarted = Promise.withResolvers<void>();
			const releaseFrozenSend = Promise.withResolvers<void>();
			let lifecycleSends = 0;
			const session = {
				send: async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
					calls.push({ method, params });
					if (method === "Page.setWebLifecycleState") {
						lifecycleSends++;
						if (lifecycleSends === 1) {
							frozenStarted.resolve();
							await releaseFrozenSend.promise;
						}
					}
					return {};
				},
				detach: async (): Promise<void> => undefined,
			};
			const { tab } = makeStubTab({
				browser: {
					browser: { targets: () => [{ _targetId: "stub-target-1", createCDPSession: async () => session }] },
				},
			});

			const freeze = setTabFrozenForTest(tab, true);
			await frozenStarted.promise;
			// Owner promotes to persist with no run involved: the freeze
			// must still undo instead of recording a frozen persist tab.
			tab.persist = true;
			releaseFrozenSend.resolve();

			expect(await freeze).toBe(false);
			expect(tab.frozen).toBe(false);
			expect(calls.map(call => call.method)).toEqual([
				"Page.enable",
				"Page.setWebLifecycleState",
				"Page.setWebLifecycleState",
			]);
			expect(calls.at(-1)?.params).toEqual({ state: "active" });
		});

		it("records frozen when the race undo itself fails", async () => {
			const calls: CdpCall[] = [];
			const frozenStarted = Promise.withResolvers<void>();
			const releaseFrozenSend = Promise.withResolvers<void>();
			let lifecycleSends = 0;
			const session = {
				send: async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
					calls.push({ method, params });
					if (method === "Page.setWebLifecycleState") {
						lifecycleSends++;
						if (lifecycleSends === 1) {
							frozenStarted.resolve();
							await releaseFrozenSend.promise;
						} else {
							throw new Error("undo lost");
						}
					}
					return {};
				},
				detach: async (): Promise<void> => undefined,
			};
			const { tab } = makeStubTab({
				browser: {
					browser: { targets: () => [{ _targetId: "stub-target-1", createCDPSession: async () => session }] },
				},
			});

			const freeze = setTabFrozenForTest(tab, true);
			await frozenStarted.promise;
			tab.pending.set("run-1", {} as unknown as PendingRun);
			releaseFrozenSend.resolve();

			// No transition happened, but the frozen frame very likely landed
			// while its undo did not (initial attempt plus one retry): later
			// runs must resume via unfreeze.
			expect(await freeze).toBe(false);
			expect(tab.frozen).toBe(true);
			expect(calls.map(call => call.method)).toEqual([
				"Page.enable",
				"Page.setWebLifecycleState",
				"Page.setWebLifecycleState",
				"Page.setWebLifecycleState",
			]);
		});

		it("recovers the in-flight run when the race undo succeeds on retry", async () => {
			const calls: CdpCall[] = [];
			const frozenStarted = Promise.withResolvers<void>();
			const releaseFrozenSend = Promise.withResolvers<void>();
			let lifecycleSends = 0;
			const session = {
				send: async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
					calls.push({ method, params });
					if (method === "Page.setWebLifecycleState") {
						lifecycleSends++;
						if (lifecycleSends === 1) {
							frozenStarted.resolve();
							await releaseFrozenSend.promise;
						} else if (lifecycleSends === 2) {
							throw new Error("undo blip");
						}
					}
					return {};
				},
				detach: async (): Promise<void> => undefined,
			};
			const { tab } = makeStubTab({
				browser: {
					browser: { targets: () => [{ _targetId: "stub-target-1", createCDPSession: async () => session }] },
				},
			});

			const freeze = setTabFrozenForTest(tab, true);
			await frozenStarted.promise;
			tab.pending.set("run-1", {} as unknown as PendingRun);
			releaseFrozenSend.resolve();

			expect(await freeze).toBe(false);
			expect(tab.frozen).toBe(false);
			expect(calls.map(call => call.method)).toEqual([
				"Page.enable",
				"Page.setWebLifecycleState",
				"Page.setWebLifecycleState",
				"Page.setWebLifecycleState",
			]);
			expect(calls.at(-1)?.params).toEqual({ state: "active" });
		});
	});

	describe("browser settle — one lifecycle transition per tab", () => {
		for (const depth of [0, 1, 2, 3, 4, 5, 6]) {
			it(`sends no command after a cancel that lands as the session opens (depth ${depth})`, async () => {
				const controller = new AbortController();
				const freezing = scriptedTab([], {}, { abortOnSession: { controller, depth } });
				expect(await setTabFrozenForTest(freezing.tab, true, controller.signal)).toBe(false);
				await drainCallbacks();
				// Only the undo a freeze already sent is owed may follow the cancel.
				const before = freezing.calls.slice(0, freezing.callsAtAbort());
				const owesUndo = before.some(call => (call.params as { state?: string })?.state === "frozen");
				expect(freezing.calls.slice(freezing.callsAtAbort())).toEqual(
					owesUndo ? [{ method: "Page.setWebLifecycleState", params: { state: "active" } }] : [],
				);
				expect(freezing.tab.frozen).toBe(false);

				const resumeController = new AbortController();
				const resuming = scriptedTab(
					[],
					{ frozen: true },
					{ abortOnSession: { controller: resumeController, depth } },
				);
				expect(await unfreezeTabSessionForTest(resuming.tab, resumeController.signal)).toBe(false);
				await drainCallbacks();
				expect(resuming.calls.length).toBe(resuming.callsAtAbort());
			});
		}

		it("returns at once when its caller cancels during the undo it owes, and sends no command beyond that undo", async () => {
			// A run registers while the freeze is in flight: the freeze owes an undo. The caller gives up during it.
			const page = scriptedTab(["hold", "hold", "refuse"]);
			const controller = new AbortController();
			const freezing = setTabFrozenForTest(page.tab, true, controller.signal);
			await page.sent(0);
			page.tab.pending.set("run-1", {} as unknown as PendingRun);
			page.release(0);
			await page.sent(1);
			controller.abort(new Error("settle gave up"));
			const transition = page.tab.lifecycle;
			expect(await settledYet(freezing)).toBe(true);
			expect(await freezing).toBe(false);
			page.releaseRefused(1);
			await transition;
			await drainCallbacks();
			// The undo is one `active` and its one retry, both refused: the page is frozen, and the tab says so.
			expect(page.lifecycle()).toEqual(["frozen", "active", "active"]);
			expect(page.tab.frozen).toBe(true);
			expect(page.tab.lifecycle).toBeUndefined();
		}, 5_000);

		for (const second of ["ok", "throw"] as const) {
			it(`treats an undo whose send throws as refused: it retries, and keeps the tab marked frozen until confirmed (retry ${second})`, async () => {
				const page = scriptedTab(["hold", "throw", second]);
				const controller = new AbortController();
				const freezing = setTabFrozenForTest(page.tab, true, controller.signal);
				await page.sent(0);
				controller.abort(new Error("settle gave up"));
				const transition = page.tab.lifecycle;
				expect(await freezing).toBe(false);
				page.release(0);
				await transition;
				expect(page.lifecycle()).toEqual(["frozen", "active", "active"]);
				expect(page.tab.frozen).toBe(second === "ok" ? false : true);
			}, 5_000);
		}

		it("releases the tab's lane when Chromium never answers the lifecycle command, and freezes again at the next settle", async () => {
			const page = scriptedTab(["hold"]);
			await withLookupBound(50, async () => {
				expect(await setTabFrozenForTest(page.tab, true)).toBe(false);
			});
			await drainCallbacks();
			expect(page.tab.lifecycle).toBeUndefined();
			// The freeze may or may not have landed: the next settle sends it again, the next run resumes first.
			expect(page.tab.frozen).toBe("unknown");
			expect(await setTabFrozenForTest(page.tab, true)).toBe(true);
			expect(page.lifecycle()).toEqual(["frozen", "frozen"]);
			expect(page.tab.frozen).toBe(true);
			page.release(0);
		}, 5_000);

		it("does not trust a resume Chromium did not confirm in time: the next settle freezes the page again", async () => {
			const page = scriptedTab(["hold", "hold"], { frozen: true });
			await withLookupBound(50, async () => {
				expect(await unfreezeTabSessionForTest(page.tab)).toBe(false);
			});
			expect(page.lifecycle()).toEqual(["active", "active"]);
			// The late `active` may land: the tab says so, and is neither trusted frozen nor trusted active.
			expect(page.tab.frozen).toBe("unknown");
			page.release(0);
			page.release(1);
			expect(await setTabFrozenForTest(page.tab, true)).toBe(true);
			expect(page.lifecycle()).toEqual(["active", "active", "frozen"]);
			expect(page.tab.frozen).toBe(true);
		}, 5_000);

		it("does not trust a resume whose first active went unanswered when its caller cancels", async () => {
			const page = scriptedTab(["hold"], { frozen: true });
			const controller = new AbortController();
			await withLookupBound(50, async () => {
				const resuming = unfreezeTabSessionForTest(page.tab, controller.signal);
				await page.sent(0);
				const transition = page.tab.lifecycle;
				controller.abort(new ToolAbortError());
				expect(await resuming).toBe(false);
				await transition;
			});
			expect(page.lifecycle()).toEqual(["active"]);
			expect(page.tab.frozen).toBe("unknown");
			// The late `active` lands: the next settle freezes the page again.
			page.release(0);
			expect(await setTabFrozenForTest(page.tab, true)).toBe(true);
			expect(page.lifecycle()).toEqual(["active", "frozen"]);
		}, 5_000);

		it("does not trust a resume whose first active went unanswered when its retry is refused", async () => {
			const page = scriptedTab(["hold", "refuse"], { frozen: true });
			await withLookupBound(50, async () => {
				expect(await unfreezeTabSessionForTest(page.tab)).toBe(false);
			});
			expect(page.lifecycle()).toEqual(["active", "active"]);
			expect(page.tab.frozen).toBe("unknown");
			page.release(0);
			expect(await setTabFrozenForTest(page.tab, true)).toBe(true);
		}, 5_000);

		it("does not trust an undo whose first active went unanswered when its retry is refused", async () => {
			const page = scriptedTab(["ok", "hold", "refuse"]);
			const controller = new AbortController();
			await withLookupBound(50, async () => {
				const freezing = setTabFrozenForTest(page.tab, true, controller.signal);
				// The caller gives up as the confirmed freeze lands: the freeze owes its undo.
				await page.sent(0);
				const transition = page.tab.lifecycle;
				controller.abort(new Error("settle gave up"));
				expect(await freezing).toBe(false);
				await transition;
			});
			expect(page.lifecycle()).toEqual(["frozen", "active", "active"]);
			expect(page.tab.frozen).toBe("unknown");
			page.release(1);
			expect(await setTabFrozenForTest(page.tab, true)).toBe(true);
		}, 5_000);

		it("retries a resume on a new session when the first session does not attach", async () => {
			const page = scriptedTab([], { frozen: true }, { refuseAttach: [1] });
			// Session 0 is the crash check's; session 1, the first thaw attempt's, is refused.
			expect(await unfreezeTabSessionForTest(page.tab)).toBe(true);
			expect(page.opens()).toBe(3);
			expect(page.lifecycle()).toEqual(["active"]);
			expect(page.tab.frozen).toBe(false);
		}, 5_000);

		it("does not trust a resume whose active reply was lost with its session when the retry is refused", async () => {
			const page = realRegistryTab(["lost", "refuse"], { frozen: true });
			expect(await unfreezeTabSessionForTest(page.tab)).toBe(false);
			// The page applied the first `active`; Chromium refused the retry on a fresh session.
			expect(page.applied()).toEqual(["active"]);
			expect(page.sent()).toBe(2);
			expect(page.tab.frozen).toBe("unknown");
			// The next settle freezes the page again.
			expect(await setTabFrozenForTest(page.tab, true)).toBe(true);
			expect(page.applied()).toEqual(["active", "frozen"]);
		}, 5_000);

		it("retries an undo on a fresh session when its active reply was lost with the first session", async () => {
			// A run registers while `frozen` is in flight, so the freeze owes its undo.
			const page = realRegistryTab(
				["ok", "lost", "ok"],
				{},
				{
					onLifecycle: (n, tab) => {
						if (n === 0) tab.pending.set("run-1", {} as unknown as PendingRun);
					},
				},
			);
			expect(await setTabFrozenForTest(page.tab, true)).toBe(false);
			expect(page.applied()).toEqual(["frozen", "active", "active"]);
			// The freeze's session, then a fresh one for the undo's retry.
			expect(page.opens()).toBe(2);
			expect(page.tab.frozen).toBe(false);
		}, 5_000);

		it("sends no undo on a fresh session once the tab was marked dead while that session attached", async () => {
			// A run registers while `frozen` is in flight, so the freeze owes its undo; its first `active` reply is lost.
			const page = realRegistryTab(
				["ok", "lost"],
				{},
				{
					onLifecycle: (n, tab) => {
						if (n === 0) tab.pending.set("run-1", {} as unknown as PendingRun);
					},
					// The tab is released while the undo's fresh session attaches.
					onAttach: (n, tab) => {
						if (n === 1) tab.state = "dead";
					},
				},
			);
			expect(await setTabFrozenForTest(page.tab, true)).toBe(false);
			expect(page.opens()).toBe(2);
			expect(page.sent()).toBe(2);
			expect(page.applied()).toEqual(["frozen", "active"]);
		}, 5_000);

		it("does not trust a freeze whose frozen reply was lost with its session: the next run resumes the page", async () => {
			const page = realRegistryTab(["lost"]);
			expect(await setTabFrozenForTest(page.tab, true)).toBe(false);
			expect(page.applied()).toEqual(["frozen"]);
			expect(page.tab.frozen).toBe("unknown");
			expect(await unfreezeTabSessionForTest(page.tab)).toBe(true);
			expect(page.applied()).toEqual(["frozen", "active"]);
			expect(page.tab.frozen).toBe(false);
		}, 5_000);

		it("takes Chromium's error reply to active for a refusal: the tab stays frozen", async () => {
			const page = realRegistryTab(["refuse", "refuse"], { frozen: true });
			expect(await unfreezeTabSessionForTest(page.tab)).toBe(false);
			expect(page.sent()).toBe(2);
			expect(page.applied()).toEqual([]);
			expect(page.tab.frozen).toBe(true);
		}, 5_000);

		it("takes a lifecycle command on a session that closed before it for one never sent: the tab stays frozen", async () => {
			const page = realRegistryTab([], { frozen: true }, { detachOnAttach: true });
			expect(await unfreezeTabSessionForTest(page.tab)).toBe(false);
			expect(page.sent()).toBe(0);
			expect(page.tab.frozen).toBe(true);
		}, 5_000);

		it("freezes a page whose Page.enable send throws synchronously", async () => {
			const page = scriptedTab([], {}, { throwOn: ["Page.enable"] });
			expect(await setTabFrozenForTest(page.tab, true)).toBe(true);
			expect(page.lifecycle()).toEqual(["frozen"]);
			expect(page.tab.frozen).toBe(true);
		}, 5_000);

		for (const depth of [0, 1, 2, 3, 4, 5, 6]) {
			it(`sends nothing on a thaw session once a cancel lands as it opens (depth ${depth})`, async () => {
				const controller = new AbortController();
				// Session 0 is the crash check's; the cancel lands `depth` callbacks after session 1, the thaw's, opens.
				// A command sent before it may land and is recorded; none may follow it.
				const page = scriptedTab([], { frozen: true }, { abortOnSession: { controller, depth, session: 1 } });
				expect(await unfreezeTabSessionForTest(page.tab, controller.signal)).toBe(false);
				await drainCallbacks();
				expect(page.calls.slice(page.callsAtAbort())).toEqual([]);
				// With no `active` sent before the cancel, nothing could have resumed the page.
				if (!page.calls.slice(0, page.callsAtAbort()).some(call => call.method === "Page.setWebLifecycleState")) {
					expect(page.tab.frozen).toBe(true);
				}
			}, 5_000);

			it(`starts no wait for a page once a cancel lands as Chromium confirms it exists (depth ${depth})`, async () => {
				const { tab, calls, target } = makeStubTab();
				const controller = new AbortController();
				const probeState: { waits?: () => number } = {};
				let waitsAtCancel: number | undefined;
				const late = lateTargetBrowser(target, {
					probe: () => {
						const answered = Promise.resolve(TARGET_EXISTS);
						let chain: Promise<unknown> = answered;
						for (let i = 0; i < depth; i++) chain = chain.then(() => undefined);
						void chain.then(() => {
							waitsAtCancel = probeState.waits?.();
							controller.abort(new Error("settle gave up"));
						});
						return answered;
					},
				});
				probeState.waits = late.waits;
				tab.browser = late.browser;
				expect(await setTabFrozenForTest(tab, true, controller.signal)).toBe(false);
				await drainCallbacks();
				// A wait started before the cancel is ended by it; none may start after it.
				expect(waitsAtCancel).toBeDefined();
				expect(late.waits()).toBe(waitsAtCancel ?? -1);
				expect(calls.length).toBe(0);
			}, 5_000);
		}

		it("holds a run's resume until a freeze in flight is reconciled, then resumes a page its undo left frozen", async () => {
			const page = scriptedTab(["hold", "refuse", "refuse"]);
			const freezing = setTabFrozenForTest(page.tab, true);
			await page.sent(0);
			// The run registers and resumes the tab while the freeze is in flight.
			page.tab.pending.set("run-1", {} as unknown as PendingRun);
			const resuming = unfreezeTabSessionForTest(page.tab);
			expect(await settledYet(resuming)).toBe(false);
			page.release(0);
			expect(await freezing).toBe(false);
			expect(await resuming).toBe(true);
			expect(page.lifecycle()).toEqual(["frozen", "active", "active", "active"]);
			expect(page.tab.frozen).toBe(false);
		}, 5_000);

		it("resumes a page a cancelled freeze's undo left frozen before a reuse makes the tab persistent", async () => {
			const page = scriptedTab(["hold", "refuse", "refuse"]);
			const controller = new AbortController();
			const freezing = setTabFrozenForTest(page.tab, true, controller.signal);
			await page.sent(0);
			controller.abort(new Error("settle gave up"));
			expect(await freezing).toBe(false);
			// The reuse resumes the tab first, then applies `persist`.
			const resuming = unfreezeTabSessionForTest(page.tab);
			expect(await settledYet(resuming)).toBe(false);
			page.release(0);
			expect(await resuming).toBe(true);
			page.tab.persist = true;
			expect(page.lifecycle()).toEqual(["frozen", "active", "active", "active"]);
			expect(page.tab.frozen).toBe(false);
		}, 5_000);

		it("resumes a frozen tab that has become persistent", async () => {
			const { tab, calls } = makeStubTab({ frozen: true, persist: true });
			expect(await unfreezeTabSessionForTest(tab)).toBe(true);
			expect(tab.frozen).toBe(false);
			expect(calls.at(-1)).toEqual({ method: "Page.setWebLifecycleState", params: { state: "active" } });
		});

		it("starts a newer freeze only after an older freeze's late undo, so the undo cannot cancel it", async () => {
			const page = scriptedTab(["hold", "hold"]);
			const controller = new AbortController();
			const older = setTabFrozenForTest(page.tab, true, controller.signal);
			await page.sent(0);
			controller.abort(new Error("settle gave up"));
			expect(await older).toBe(false);
			page.release(0);
			await page.sent(1);
			const newer = setTabFrozenForTest(page.tab, true);
			await drainCallbacks();
			expect(page.lifecycle()).toEqual(["frozen", "active"]);
			page.release(1);
			expect(await newer).toBe(true);
			expect(page.lifecycle()).toEqual(["frozen", "active", "frozen"]);
			expect(page.tab.frozen).toBe(true);
		}, 5_000);

		it("freezes a listed tab at turn settle although another listed tab can be matched only by a CDP call that never answers", async () => {
			// Turn settle's own budget: the first pass matches pages by the id Puppeteer already holds, with no CDP call.
			const owner = "session-settle-scan-only";
			const opaque = makeStubTab({ name: "settle-scan-opaque", ownerSessionId: owner });
			opaque.tab.browser = {
				browser: { targets: () => [{ createCDPSession: NO_ANSWER }] },
			} as unknown as TabSession["browser"];
			const listed = makeStubTab({ name: "settle-scan-listed", ownerSessionId: owner });
			getTabsMapForTest().set(opaque.tab.name, opaque.tab);
			getTabsMapForTest().set(listed.tab.name, listed.tab);
			try {
				await freezeTabsAtSettle(owner).catch(() => undefined);
				expect(listed.tab.frozen).toBe(true);
				expect(opaque.tab.frozen).toBe(false);
			} finally {
				getTabsMapForTest().delete(opaque.tab.name);
				getTabsMapForTest().delete(listed.tab.name);
			}
		}, 10_000);

		it("freezes a listed tab at turn settle although another tab's earlier freeze is still being undone", async () => {
			const owner = "session-settle-busy-lane";
			const busy = scriptedTab(["hold", "hold"], { name: "settle-busy", ownerSessionId: owner });
			const controller = new AbortController();
			const older = setTabFrozenForTest(busy.tab, true, controller.signal);
			await busy.sent(0);
			controller.abort(new Error("an earlier settle gave up"));
			expect(await older).toBe(false);
			busy.release(0);
			// The busy tab's undo now waits on Chromium for as long as this test holds it.
			await busy.sent(1);
			const listed = makeStubTab({ name: "settle-busy-listed", ownerSessionId: owner });
			getTabsMapForTest().set(busy.tab.name, busy.tab);
			getTabsMapForTest().set(listed.tab.name, listed.tab);
			try {
				await freezeTabsAtSettle(owner).catch(() => undefined);
				expect(listed.tab.frozen).toBe(true);
			} finally {
				busy.release(1);
				getTabsMapForTest().delete(busy.tab.name);
				getTabsMapForTest().delete(listed.tab.name);
			}
		}, 10_000);

		it("gives up a target comparison still awaiting Chromium's answer once its caller cancels, and detaches it", async () => {
			const sent = Promise.withResolvers<void>();
			const detached = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<unknown>();
			const { tab } = makeStubTab();
			tab.browser = {
				browser: {
					targets: () => [
						{
							createCDPSession: async () => ({
								send: () => {
									sent.resolve();
									return answer.promise;
								},
								detach: async (): Promise<void> => detached.resolve(),
							}),
						},
					],
				},
			} as unknown as TabSession["browser"];
			const controller = new AbortController();
			const freezing = setTabFrozenForTest(tab, true, controller.signal);
			await sent.promise;
			controller.abort(new Error("settle gave up"));
			expect(await freezing).toBe(false);
			// Detached while Chromium's answer is still outstanding.
			expect(await settledYet(detached.promise)).toBe(true);
			answer.resolve({ targetInfo: { targetId: "other" } });
		}, 5_000);

		it("sends no target comparison once its caller cancels while the comparison's session opens", async () => {
			const sent: string[] = [];
			const opened = Promise.withResolvers<void>();
			const attached = Promise.withResolvers<void>();
			const { tab } = makeStubTab();
			tab.browser = {
				browser: {
					targets: () => [
						{
							createCDPSession: async () => {
								opened.resolve();
								await attached.promise;
								return {
									send: async (method: string) => {
										sent.push(method);
										return { targetInfo: { targetId: "other" } };
									},
									detach: async (): Promise<void> => undefined,
								};
							},
						},
					],
				},
			} as unknown as TabSession["browser"];
			const controller = new AbortController();
			const freezing = setTabFrozenForTest(tab, true, controller.signal);
			await opened.promise;
			controller.abort(new Error("settle gave up"));
			expect(await freezing).toBe(false);
			attached.resolve();
			await drainCallbacks();
			expect(sent).toEqual([]);
		}, 5_000);

		it("gives up on a session that never opens at its bound, so the tab's next transition is not held up", async () => {
			const { tab } = makeStubTab();
			tab.browser = {
				browser: { targets: () => [{ _targetId: "stub-target-1", createCDPSession: NO_ANSWER }] },
			} as unknown as TabSession["browser"];
			await withLookupBound(50, async () => {
				expect(await setTabFrozenForTest(tab, true)).toBe(false);
			});
			expect(tab.lifecycle).toBeUndefined();
			expect(tab.frozen).toBe(false);
		}, 5_000);

		it("removes its crash listener although its session's detach fails", async () => {
			const listeners = new Set<unknown>();
			const { tab } = makeStubTab({ frozen: true });
			const session = {
				send: async (): Promise<Record<string, unknown>> => ({}),
				detach: async (): Promise<void> => {
					throw new Error("detach refused");
				},
				once: (_event: string, listener: unknown): void => {
					listeners.add(listener);
				},
				off: (_event: string, listener: unknown): void => {
					listeners.delete(listener);
				},
			};
			tab.browser = {
				browser: { targets: () => [{ _targetId: "stub-target-1", createCDPSession: async () => session }] },
			} as unknown as TabSession["browser"];
			expect(await unfreezeTabSessionForTest(tab)).toBe(true);
			expect(listeners.size).toBe(0);
		});
	});

	describe("browser settle — pre-run resume", () => {
		it("reports resumable tabs without touching CDP", async () => {
			const { tab, calls } = makeStubTab();
			expect(await unfreezeTabSessionForTest(tab)).toBe(true);
			expect(calls.length).toBe(0);
		});

		it("resumes a frozen tab and clears the flag", async () => {
			const { tab, calls } = makeStubTab({ frozen: true });
			expect(await unfreezeTabSessionForTest(tab)).toBe(true);
			expect(tab.frozen).toBe(false);
			expect(calls.map(call => call.method)).toEqual([
				"Inspector.enable",
				"Page.enable",
				"Page.setWebLifecycleState",
			]);
			expect(calls.at(-1)?.params).toEqual({ state: "active" });
		});

		it("fails a refused resume so the run errors instead of stalling", async () => {
			const { tab, calls } = makeStubTab({
				frozen: true,
				browser: {
					browser: {
						targets: () => [
							{
								_targetId: "stub-target-1",
								createCDPSession: async () => ({
									send: async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
										calls.push({ method, params });
										if (method === "Page.setWebLifecycleState") throw new Error("refused");
										return {};
									},
									detach: async (): Promise<void> => undefined,
									once: (): void => undefined,
									off: (): void => undefined,
								}),
							},
						],
					},
				},
			});
			expect(await unfreezeTabSessionForTest(tab)).toBe(false);
			expect(tab.frozen).toBe(true);
		});

		it("lets a run proceed when the frozen target is already gone, without waiting for it", async () => {
			const gone = goneTargetBrowser();
			const { tab, calls } = makeStubTab({ frozen: true, browser: { browser: gone.browser } });
			expect(await unfreezeTabSessionForTest(tab)).toBe(true);
			expect(calls.length).toBe(0);
			expect(gone.waits()).toBe(0);
		});

		it("does not report a resume when Chromium does not say whether the target exists", async () => {
			const { tab, calls, target } = makeStubTab({ frozen: true });
			tab.browser = lateTargetBrowser(target, {
				probe: async () => {
					throw new Error("Target.getTargetInfo timed out. Increase the 'protocolTimeout' setting");
				},
			}).browser;
			expect(await unfreezeTabSessionForTest(tab)).toBe(false);
			expect(tab.frozen).toBe(true);
			expect(calls.length).toBe(0);
		});

		it("does not report a resume when a target Chromium has is not listed within the lookup's bound", async () => {
			const { tab, calls, target } = makeStubTab({ frozen: true });
			tab.browser = lateTargetBrowser(target, { detach: NO_ANSWER }).browser;
			expect(await withLookupBound(50, () => unfreezeTabSessionForTest(tab))).toBe(false);
			expect(tab.frozen).toBe(true);
			expect(calls.length).toBe(0);
		}, 5_000);

		it("stops resuming once the caller cancels", async () => {
			const { tab, calls, target } = makeStubTab({ frozen: true });
			const late = lateTargetBrowser(target, { probe: NO_ANSWER });
			tab.browser = late.browser;
			const controller = new AbortController();
			const resuming = unfreezeTabSessionForTest(tab, controller.signal);
			await late.probed;
			controller.abort(new ToolAbortError());
			expect(await resuming).toBe(false);
			expect(tab.frozen).toBe(true);
			expect(calls.length).toBe(0);
		}, 5_000);

		for (const step of ["attach", "Inspector.enable"]) {
			it(`stops a resume cancelled while ${step} is outstanding, and sends nothing after it`, async () => {
				const held = holdingTab(step, { frozen: true });
				const controller = new AbortController();
				const resuming = unfreezeTabSessionForTest(held.tab, controller.signal);
				await held.reached;
				const sentBefore = held.calls.length;
				controller.abort(new ToolAbortError());
				expect(await resuming).toBe(false);
				held.release();
				await drainCallbacks();
				expect(held.calls.length).toBe(sentBefore);
				expect(held.calls.some(call => call.method === "Page.setWebLifecycleState")).toBe(false);
				expect(held.tab.frozen).toBe(true);
			}, 5_000);
		}

		for (const step of ["Inspector.enable", "Page.enable"]) {
			it(`still sends active to a frozen page whose ${step} is never answered`, async () => {
				// The crash check and `Page.enable` are optional: neither may use up the chance to send `active`.
				const held = holdingTab(step, { frozen: true });
				try {
					expect(await withLookupBound(50, () => unfreezeTabSessionForTest(held.tab))).toBe(true);
					expect(held.calls.at(-1)).toEqual({ method: "Page.setWebLifecycleState", params: { state: "active" } });
					expect(held.tab.frozen).toBe(false);
				} finally {
					held.release();
				}
			}, 5_000);
		}

		it("records the page as resumed when the resume Chromium applies lands after its caller cancelled", async () => {
			const held = holdingTab("Page.setWebLifecycleState", { frozen: true });
			const controller = new AbortController();
			const resuming = unfreezeTabSessionForTest(held.tab, controller.signal);
			await held.reached;
			controller.abort(new ToolAbortError());
			expect(await resuming).toBe(false);
			expect(held.tab.frozen).toBe(true);
			held.release();
			await drainCallbacks();
			expect(held.tab.frozen).toBe(false);
			expect(held.calls.filter(call => call.method === "Page.setWebLifecycleState")).toHaveLength(1);
		}, 5_000);
	});

	describe("browser settle — spawned kill guards", () => {
		function stubBrowser(overrides: Record<string, unknown> = {}): BrowserHandle {
			return { kind: { kind: "headless" }, ...overrides } as unknown as BrowserHandle;
		}

		it("never touches non-spawned browsers", async () => {
			await expect(ensureSpawnedKilledForTest(stubBrowser())).resolves.toBeUndefined();
			await expect(
				ensureSpawnedKilledForTest(stubBrowser({ kind: { kind: "connected", cdpUrl: "http://x" } })),
			).resolves.toBeUndefined();
		});

		it("skips exited or untracked spawned apps", async () => {
			await expect(
				ensureSpawnedKilledForTest(
					stubBrowser({ kind: { kind: "spawned", path: "/x" }, pid: 1, subprocess: { exitCode: 0 } }),
				),
			).resolves.toBeUndefined();
			await expect(
				ensureSpawnedKilledForTest(stubBrowser({ kind: { kind: "spawned", path: "/x" }, pid: 1 })),
			).resolves.toBeUndefined();
			await expect(
				ensureSpawnedKilledForTest(stubBrowser({ kind: { kind: "spawned", path: "/x" } })),
			).resolves.toBeUndefined();
		});
	});

	describe("browser settle — idle-close eligibility", () => {
		const NOW = 1_000_000;
		function candidate(overrides: Record<string, unknown> = {}): TabSession {
			return makeStubTab({ lastActivityAt: NOW - 120_000, ...overrides }).tab;
		}

		it("never selects other owners, opt-outs, foreign kinds, dead, or executing tabs", () => {
			const cases: Array<[string, Record<string, unknown>]> = [
				["other owner", { ownerSessionId: "session-other" }],
				["persist opt-out", { persist: true }],
				["relay", { kindTag: "relay" }],
				["connected", { kindTag: "connected" }],
				["spawned", { kindTag: "spawned" }],
				["cmux backend", { backend: "cmux", kindTag: "cmux" }],
				["dead tab", { state: "dead" }],
			];
			for (const [label, overrides] of cases) {
				expect(isIdleCloseCandidate(candidate(overrides), "session-stub", NOW, 60_000), label).toBe(false);
			}
			const executing = candidate();
			executing.pending.set("run-1", {} as unknown as PendingRun);
			expect(isIdleCloseCandidate(executing, "session-stub", NOW, 60_000)).toBe(false);
		});
	});

	describe("browser settle — ownership and bookkeeping", () => {
		afterEach(async () => {
			try {
				await drainAllTabs();
			} finally {
				vi.restoreAllMocks();
			}
		});

		it("acquireTab records persist and activity; reuse preserves persist and refreshes activity", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-bookkeeping"), { cwd: "/tmp" });

			const before = Date.now();
			const first = await acquireTab("settle-book", browser, {
				timeoutMs: 1_000,
				ownerSessionId: "session-A",
				persist: true,
			});
			expect(first.tab.persist).toBe(true);
			expect(first.tab.frozen).toBe(false);
			expect(first.tab.lastActivityAt).toBeGreaterThanOrEqual(before);
			// Backdate, then reuse under a different session without persist: the
			// creator's opt-out and ownership survive, the clock refreshes.
			first.tab.lastActivityAt -= 60_000;
			const stale = first.tab.lastActivityAt;
			const second = await acquireTab("settle-book", browser, { timeoutMs: 1_000, ownerSessionId: "session-B" });
			expect(second.tab).toBe(first.tab);
			expect(second.created).toBe(false);
			expect(second.tab.ownerSessionId).toBe("session-A");
			expect(second.tab.persist).toBe(true);
			expect(second.tab.lastActivityAt).toBeGreaterThan(stale);
		});

		it("freezeTabsForOwner skips non-headless tabs", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-freeze-skip"), { cwd: "/tmp" });
			const { tab } = await acquireTab("settle-cmux", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });

			expect(await freezeTabsForOwner("session-A")).toBe(0);
			expect(tab.frozen).toBe(false);
			expect(tab.state).toBe("alive");
		});

		it("releaseIdleTabsForOwner skips non-headless tabs even when ancient", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-idle-skip"), { cwd: "/tmp" });
			const { tab } = await acquireTab("settle-old", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			tab.lastActivityAt = Date.now() - 3_600_000;

			expect(await releaseIdleTabsForOwner("session-A", { idleMs: 60_000 })).toBe(0);
			expect(getTabsMapForTest().has("settle-old")).toBe(true);
		});

		it("refreshes activity when a run completes", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-complete"), { cwd: "/tmp" });
			const { tab } = await acquireTab("settle-done", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			tab.lastActivityAt = Date.now() - 3_600_000;

			const result = await runInTab("settle-done", {
				code: "return 42;",
				timeoutMs: 5_000,
				session: makeSession("/tmp"),
			});
			expect(result.returnValue).toBe(42);
			expect(tab.lastActivityAt).toBeGreaterThan(Date.now() - 5_000);
		});

		it("fails the run instead of dispatching onto an unresumable page", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-unresumable"), { cwd: "/tmp" });
			const { tab } = await acquireTab("settle-stuck", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			tab.frozen = true;

			await expect(
				runInTab("settle-stuck", { code: "return 1;", timeoutMs: 5_000, session: makeSession("/tmp") }),
			).rejects.toThrow(/could not be resumed/);
			expect(tab.pending.size).toBe(0);
			expect(getTabsMapForTest().has("settle-stuck")).toBe(true);
		});

		it("rejects an already-aborted run before dispatching", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-abort"), { cwd: "/tmp" });
			const { tab } = await acquireTab("settle-cancelled", browser, {
				timeoutMs: 1_000,
				ownerSessionId: "session-A",
			});

			await expect(
				runInTab("settle-cancelled", {
					code: "return 1;",
					timeoutMs: 5_000,
					session: makeSession("/tmp"),
					signal: AbortSignal.abort(),
				}),
			).rejects.toThrow(ToolAbortError);
			expect(tab.pending.size).toBe(0);
			expect(getTabsMapForTest().has("settle-cancelled")).toBe(true);
		});

		it("contains a tab-worker termination race when an in-flight run is aborted", async () => {
			const name = "settle-terminated-worker";
			const messages: string[] = [];
			const worker = {
				mode: "worker",
				send(message: { type: string }): void {
					messages.push(message.type);
					if (message.type === "abort") {
						throw new DOMException("Worker has been terminated", "InvalidStateError");
					}
				},
				onMessage: (): (() => void) => () => {},
				onError: (): (() => void) => () => {},
				terminate: async (): Promise<void> => undefined,
			};
			const { tab } = makeStubTab({ name, worker });
			getTabsMapForTest().set(name, tab);
			const controller = new AbortController();

			try {
				const run = runInTab(name, {
					code: "await Promise.withResolvers().promise;",
					timeoutMs: 60_000,
					session: makeSession("/tmp"),
					signal: controller.signal,
				});
				await Promise.resolve();
				expect(messages).toEqual(["run"]);
				const pending = tab.pending.values().next().value;
				expect(pending).toBeDefined();

				controller.abort(new ToolAbortError("cell timeout"));
				pending?.reject(new ToolAbortError("cell timeout"));

				await expect(run).rejects.toThrow("cell timeout");
				expect(messages).toEqual(["run", "abort"]);
			} finally {
				getTabsMapForTest().delete(name);
			}
		});

		/** The budget fields of a `run` message the supervisor sent a tab worker. */
		interface RunBudget {
			timeoutMs: number;
			reportedTimeoutMs?: number;
		}

		/**
		 * A tab worker that records the messages the supervisor sends it, and never answers. `runs` collects the budget
		 * each `run` message gives the worker.
		 */
		function recordingWorker(messages: string[], runs: RunBudget[] = []): Record<string, unknown> {
			return {
				mode: "worker",
				send(message: { type: string } & Partial<RunBudget>): void {
					messages.push(message.type);
					if (message.type === "run" && message.timeoutMs !== undefined) {
						runs.push({ timeoutMs: message.timeoutMs, reportedTimeoutMs: message.reportedTimeoutMs });
					}
				},
				onMessage: (): (() => void) => () => {},
				onError: (): (() => void) => () => {},
				terminate: async (): Promise<void> => undefined,
			};
		}

		/**
		 * A `performance.now()` that moves only when the test advances it, so a budget's arithmetic is exact. It starts
		 * at a whole millisecond: from a fractional start, `(start + 600) - start` can read 599.99…, and the budget's
		 * `Math.ceil` then gives 1401 for 1400.
		 */
		function frozenClock(): { advance: (ms: number) => void; restore: () => void } {
			let now = Math.floor(performance.now());
			const spy = spyOn(performance, "now").mockImplementation(() => now);
			return {
				advance: ms => {
					now += ms;
				},
				restore: () => spy.mockRestore(),
			};
		}

		it("fails a run at its own timeout while an earlier freeze of its tab is still in flight, and dispatches nothing", async () => {
			const name = "settle-run-budget-queue";
			const messages: string[] = [];
			const page = scriptedTab(["hold"], { name, worker: recordingWorker(messages) });
			getTabsMapForTest().set(name, page.tab);
			try {
				// A settle's freeze is in flight: its `frozen` reply is held, so the tab's lifecycle lane stays busy.
				const freezing = setTabFrozenForTest(page.tab, true);
				await page.sent(0);
				const started = performance.now();
				await expect(
					runInTab(name, { code: "return 1;", timeoutMs: 30, session: makeSession("/tmp") }),
				).rejects.toThrow(/timed out after 30ms/);
				expect(performance.now() - started).toBeLessThan(1_000);
				expect(messages).toEqual([]);
				expect(page.tab.pending.size).toBe(0);
				page.release(0);
				await freezing;
			} finally {
				getTabsMapForTest().delete(name);
				page.release(0);
			}
		}, 5_000);

		it("ends a run waiting for an earlier freeze of its tab with the close error once the tab is closed", async () => {
			const name = "settle-run-close-in-queue";
			const messages: string[] = [];
			const page = scriptedTab(["hold"], { name, worker: recordingWorker(messages) });
			getTabsMapForTest().set(name, page.tab);
			let release: Promise<boolean> | undefined;
			try {
				// A settle's freeze is in flight with its `frozen` reply held, so the run waits in the tab's lifecycle lane.
				const freezing = setTabFrozenForTest(page.tab, true);
				await page.sent(0);
				let outcome: string | undefined;
				const run = runInTab(name, { code: "return 1;", timeoutMs: 60_000, session: makeSession("/tmp") }).then(
					() => (outcome = "ran"),
					(error: unknown) => (outcome = error instanceof Error ? error.message : String(error)),
				);
				await drainCallbacks();
				release = releaseTab(name, { kill: false, timeoutMs: 50 }).catch(() => false);
				for (let i = 0; i < 20 && outcome === undefined; i++) await drainCallbacks();
				// The run ends with the close, while the freeze's reply is still held.
				expect(outcome).toBe(`Tab "${name}" was closed`);
				expect(messages).not.toContain("run");
				page.release(0);
				await freezing;
				await run;
				expect(messages).not.toContain("run");
			} finally {
				page.release(0);
				await release;
				getTabsMapForTest().delete(name);
			}
		}, 5_000);

		it("gives the code only what the wait for an earlier freeze left of the run's timeout, and reports the timeout asked for", async () => {
			const name = "settle-run-budget-remainder";
			const messages: string[] = [];
			const runs: RunBudget[] = [];
			const page = scriptedTab(["hold"], { name, worker: recordingWorker(messages, runs) });
			getTabsMapForTest().set(name, page.tab);
			const clock = frozenClock();
			try {
				const freezing = setTabFrozenForTest(page.tab, true);
				await page.sent(0);
				const run = runInTab(name, { code: "return 1;", timeoutMs: 2_000, session: makeSession("/tmp") });
				run.catch(() => undefined);
				// The freeze holds the lane for 600 ms of the run's clock, then its reply comes.
				await drainCallbacks();
				clock.advance(600);
				page.release(0);
				await freezing;
				for (let i = 0; i < 50 && runs.length === 0; i++) await drainCallbacks();
				expect(messages).toContain("run");
				expect(runs).toEqual([{ timeoutMs: 1_400, reportedTimeoutMs: 2_000 }]);
				for (const pending of page.tab.pending.values()) pending.reject(new Error("test done"));
				await run.catch(() => undefined);
			} finally {
				clock.restore();
				getTabsMapForTest().delete(name);
				page.release(0);
			}
		}, 5_000);

		it("gives an in-process run only what its runner's import left of the timeout, and reports the timeout asked for", async () => {
			mockCmuxSocket();
			const name = "settle-inprocess-remainder";
			const browser = await acquireBrowser(makeKind("settle-inprocess-remainder"), { cwd: "/tmp" });
			await acquireTab(name, browser, { timeoutMs: 1_000 });
			const runner = spyOn(inProcessRun, "runInProcessTab");
			const clock = frozenClock();
			try {
				setAfterInProcessImportForTest(async () => clock.advance(100));
				const result = await runInTab(name, {
					code: "return 1 + 1;",
					timeoutMs: 1_000,
					session: makeSession("/tmp"),
				});
				expect(result.returnValue).toBe(2);
				expect(runner).toHaveBeenCalledTimes(1);
				expect(runner.mock.calls[0]?.[1]).toMatchObject({ timeoutMs: 900, reportedTimeoutMs: 1_000 });
			} finally {
				setAfterInProcessImportForTest(undefined);
				clock.restore();
				runner.mockRestore();
				await releaseTab(name, { kill: false });
			}
		}, 5_000);

		it("starts no in-process run whose timeout its runner's import used up", async () => {
			mockCmuxSocket();
			const name = "settle-inprocess-expired";
			const browser = await acquireBrowser(makeKind("settle-inprocess-expired"), { cwd: "/tmp" });
			await acquireTab(name, browser, { timeoutMs: 1_000 });
			const runner = spyOn(inProcessRun, "runInProcessTab");
			const clock = frozenClock();
			try {
				setAfterInProcessImportForTest(async () => clock.advance(1_000));
				await expect(
					runInTab(name, { code: "return 1 + 1;", timeoutMs: 1_000, session: makeSession("/tmp") }),
				).rejects.toThrow(
					`Browser code execution timed out after 1000ms before tab "${name}" started it; the code did not run.`,
				);
				expect(runner).not.toHaveBeenCalled();
				expect(getTabsMapForTest().get(name)?.pending.size).toBe(0);
			} finally {
				setAfterInProcessImportForTest(undefined);
				clock.restore();
				runner.mockRestore();
				await releaseTab(name, { kill: false });
			}
		}, 5_000);

		it("reports the timeout asked for when an in-process run whose runner's import used part of it times out", async () => {
			mockCmuxSocket();
			const name = "settle-inprocess-report";
			const browser = await acquireBrowser(makeKind("settle-inprocess-report"), { cwd: "/tmp" });
			await acquireTab(name, browser, { timeoutMs: 1_000 });
			const clock = frozenClock();
			try {
				setAfterInProcessImportForTest(async () => clock.advance(100));
				await expect(
					runInTab(name, { code: "await wait(60_000);", timeoutMs: 300, session: makeSession("/tmp") }),
				).rejects.toThrow("Browser code execution timed out after 300ms");
			} finally {
				setAfterInProcessImportForTest(undefined);
				clock.restore();
				await releaseTab(name, { kill: false });
			}
		}, 5_000);

		it("fails a run instead of dispatching onto a frozen page whose target Chromium does not account for", async () => {
			const name = "settle-unknown-target";
			const messages: string[] = [];
			const { tab, target } = makeStubTab({ name, worker: recordingWorker(messages), frozen: true });
			tab.browser = lateTargetBrowser(target, {
				probe: async () => {
					throw new Error("Target.getTargetInfo timed out. Increase the 'protocolTimeout' setting");
				},
			}).browser;
			getTabsMapForTest().set(name, tab);
			try {
				await expect(
					runInTab(name, { code: "return 1;", timeoutMs: 1_000, session: makeSession("/tmp") }),
				).rejects.toThrow(/could not be resumed: omp could not find its page \(Target\.getTargetInfo timed out/);
				expect(messages).toEqual([]);
				expect(tab.pending.size).toBe(0);
			} finally {
				getTabsMapForTest().delete(name);
			}
		}, 5_000);

		it("fails a run whose frozen page does not answer its resume in time, saying the resume was not confirmed", async () => {
			const name = "settle-unconfirmed-resume";
			const messages: string[] = [];
			const page = scriptedTab(["hold", "hold"], { name, worker: recordingWorker(messages), frozen: true });
			getTabsMapForTest().set(name, page.tab);
			try {
				await withLookupBound(50, async () => {
					await expect(
						runInTab(name, { code: "return 1;", timeoutMs: 5_000, session: makeSession("/tmp") }),
					).rejects.toThrow(/its resume was not confirmed: Chromium did not answer in time/);
				});
				expect(messages).toEqual([]);
				expect(page.tab.frozen).toBe("unknown");
			} finally {
				getTabsMapForTest().delete(name);
				page.release(0);
				page.release(1);
			}
		}, 5_000);

		it("ends a run cancelled while its frozen tab is being resumed, before dispatching it", async () => {
			const name = "settle-cancelled-resume";
			const messages: string[] = [];
			const { tab, target } = makeStubTab({ name, worker: recordingWorker(messages), frozen: true });
			const late = lateTargetBrowser(target, { probe: NO_ANSWER });
			tab.browser = late.browser;
			getTabsMapForTest().set(name, tab);
			const controller = new AbortController();
			try {
				const run = runInTab(name, {
					code: "return 1;",
					timeoutMs: 60_000,
					session: makeSession("/tmp"),
					signal: controller.signal,
				});
				await late.probed;
				controller.abort(new ToolAbortError());
				await expect(run).rejects.toThrow(ToolAbortError);
				expect(messages).toEqual([]);
				expect(tab.pending.size).toBe(0);
			} finally {
				getTabsMapForTest().delete(name);
			}
		}, 5_000);

		it("stops the settle sweep when its caller gives up", async () => {
			const owner = "session-sweep-stop";
			const first = makeStubTab({ name: "settle-sweep-first", ownerSessionId: owner });
			const late = lateTargetBrowser(first.target, { probe: NO_ANSWER });
			first.tab.browser = late.browser;
			let secondLookups = 0;
			const second = makeStubTab({
				name: "settle-sweep-second",
				ownerSessionId: owner,
				browser: {
					browser: {
						targets: () => {
							secondLookups++;
							return [];
						},
					},
				},
			});
			getTabsMapForTest().set(first.tab.name, first.tab);
			getTabsMapForTest().set(second.tab.name, second.tab);
			const controller = new AbortController();
			try {
				const sweep = freezeTabsForOwner(owner, controller.signal);
				await late.probed;
				const lookupsBeforeAbort = secondLookups;
				controller.abort(new Error("settle timed out"));
				expect(await sweep).toBe(0);
				await drainCallbacks();
				expect(secondLookups).toBe(lookupsBeforeAbort);
				expect(first.tab.frozen).toBe(false);
				expect(first.calls.length).toBe(0);
			} finally {
				getTabsMapForTest().delete(first.tab.name);
				getTabsMapForTest().delete(second.tab.name);
			}
		}, 5_000);

		it("freezes a listed tab at turn settle although a tab before it is not listed yet", async () => {
			// Turn settle's own budget and the lookup's production bound: the unlisted page may use all of settle's
			// budget, the listed one must not wait behind it.
			const owner = "session-settle-budget";
			const unlisted = makeStubTab({ name: "settle-budget-unlisted", ownerSessionId: owner });
			unlisted.tab.browser = lateTargetBrowser(unlisted.target).browser;
			const listed = makeStubTab({ name: "settle-budget-listed", ownerSessionId: owner });
			getTabsMapForTest().set(unlisted.tab.name, unlisted.tab);
			getTabsMapForTest().set(listed.tab.name, listed.tab);
			try {
				await freezeTabsAtSettle(owner).catch(() => undefined);
				expect(listed.tab.frozen).toBe(true);
				expect(unlisted.tab.frozen).toBe(false);
			} finally {
				getTabsMapForTest().delete(unlisted.tab.name);
				getTabsMapForTest().delete(listed.tab.name);
			}
		}, 10_000);

		it("double release is idempotent for concurrent sweep losers", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-idempotent"), { cwd: "/tmp" });
			await acquireTab("settle-twice", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });

			expect(await releaseTab("settle-twice", { kill: false })).toBe(true);
			expect(await releaseTab("settle-twice", { kill: false })).toBe(false);
			expect(getTabsMapForTest().has("settle-twice")).toBe(false);
		});

		it("honors persist only on reuse by the owning session", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-reuse-persist"), { cwd: "/tmp" });
			const first = await acquireTab("settle-rp", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			expect(first.tab.persist).toBe(false);

			const second = await acquireTab("settle-rp", browser, {
				timeoutMs: 1_000,
				ownerSessionId: "session-A",
				persist: true,
			});
			expect(second.tab).toBe(first.tab);
			expect(second.tab.persist).toBe(true);

			const third = await acquireTab("settle-rp", browser, {
				timeoutMs: 1_000,
				ownerSessionId: "session-B",
				persist: false,
			});
			expect(third.tab).toBe(first.tab);
			expect(third.tab.ownerSessionId).toBe("session-A");
			expect(third.tab.persist).toBe(true);

			// Omitted on reuse leaves a previously set value alone.
			const fourth = await acquireTab("settle-rp", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			expect(fourth.tab).toBe(first.tab);
			expect(fourth.tab.persist).toBe(true);
		});
		it("rejects reuse when the frozen tab cannot resume", async () => {
			mockCmuxSocket();
			const browser = await acquireBrowser(makeKind("settle-reuse-frozen"), { cwd: "/tmp" });
			await acquireTab("settle-frozreuse", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			const tab = getTabsMapForTest().get("settle-frozreuse");
			expect(tab).toBeDefined();
			if (tab) tab.frozen = true;

			await expect(
				acquireTab("settle-frozreuse", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" }),
			).rejects.toThrow(/could not be resumed/);
		});

		it("tears down once when two releases race the same tab", async () => {
			let clientCloses = 0;
			const closedSurfaces: string[] = [];
			spyOn(CmuxSocketClient.prototype, "connect").mockResolvedValue(undefined);
			spyOn(CmuxSocketClient.prototype, "close").mockImplementation(() => {
				clientCloses++;
			});
			spyOn(CmuxSocketClient.prototype, "request").mockImplementation(
				async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
					if (method === "browser.open_split") {
						return { surface_id: `surface-join-${++mockSurfaceSeq}`, url: "about:blank" };
					}
					if (method === "surface.close") {
						closedSurfaces.push(String(params.surface_id ?? ""));
						return {};
					}
					return {};
				},
			);
			// No pre-attached surface: the tab owns its split, so the race
			// below contends over one real teardown.
			const browser = await acquireBrowser(
				{ kind: "cmux", socketPath: "/tmp/omp-test-settle-join.sock" },
				{ cwd: "/tmp" },
			);
			await acquireTab("settle-join", browser, { timeoutMs: 1_000, ownerSessionId: "session-A" });

			// Both expressions run their synchronous prefixes in order: the
			// second lookup provably observes the first release in flight,
			// so it must join instead of redoubling teardown.
			const [first, second] = await Promise.all([
				releaseTab("settle-join", { kill: false }),
				releaseTab("settle-join", { kill: false }),
			]);
			expect(first).toBe(true);
			expect(second).toBe(true);
			expect(closedSurfaces.length).toBe(1);
			expect(clientCloses).toBe(1);
			expect(getTabsMapForTest().has("settle-join")).toBe(false);
		});

		it("settle is a no-op for unknown owners", async () => {
			expect(await freezeTabsForOwner("session-nobody")).toBe(0);
			expect(await releaseIdleTabsForOwner("session-nobody", { idleMs: 0 })).toBe(0);
			expect(await freezeTabsForOwner("")).toBe(0);
			expect(await releaseIdleTabsForOwner("", { idleMs: 0 })).toBe(0);
		});
	});

	describe("browser settle — idle deadline arithmetic", () => {
		it("returns undefined without an owner, a timeout, or tracked tabs", () => {
			expect(earliestIdleCloseInMs("session-nobody", 60_000)).toBeUndefined();
			expect(earliestIdleCloseInMs("", 60_000)).toBeUndefined();
			expect(earliestIdleCloseInMs("session-nobody", 0)).toBeUndefined();
			expect(earliestIdleCloseInMs("session-nobody", -5)).toBeUndefined();
		});
	});

	describe.skipIf(!CHROMIUM_AVAILABLE)("browser settle — real headless Chromium", () => {
		// One Chromium for these tests, held across them: each closes every tab it opened.
		let browser: BrowserHandle;

		beforeAll(async () => {
			browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
			holdBrowser(browser);
		});

		afterAll(async () => {
			await releaseBrowser(browser, { kill: true });
		});

		afterEach(async () => {
			await drainAllTabs();
		});

		it("freezes at settle, resumes transparently on run, and idle-closes", async () => {
			const session = makeSession(process.cwd());
			const name = `settle-real-${process.pid}`;
			const { tab } = await acquireTab(name, browser, {
				url: "about:blank",
				timeoutMs: 30_000,
				ownerSessionId: "session-settle-real",
			});
			expect(tab.frozen).toBe(false);

			expect(await freezeTabsForOwner("session-settle-real")).toBe(1);
			expect(tab.frozen).toBe(true);

			// A run resumes the page without the caller knowing it was frozen.
			const result = await runInTab(name, { code: "return 40 + 2;", timeoutMs: 30_000, session });
			expect(tab.frozen).toBe(false);
			expect(result.returnValue).toBe(42);

			// Backdated past the timeout, the owned tab closes. Tabs default
			// to reaping: no `persist` was passed at creation.
			expect(tab.persist).toBe(false);
			tab.lastActivityAt = Date.now() - 3_600_000;
			expect(await releaseIdleTabsForOwner("session-settle-real", { idleMs: 60_000 })).toBe(1);
			expect(getTabsMapForTest().has(name)).toBe(false);
		}, 120_000);

		it("closes a frozen tab directly", async () => {
			const name = `settle-frozclose-${process.pid}`;
			await acquireTab(name, browser, { timeoutMs: 30_000, ownerSessionId: "session-frozclose" });
			expect(await freezeTabsForOwner("session-frozclose")).toBe(1);
			expect(await releaseTab(name, { kill: false })).toBe(true);
			expect(getTabsMapForTest().has(name)).toBe(false);
		}, 120_000);

		it("reopens a frozen tab with persist without failing the resume", async () => {
			const name = `settle-frozpersist-${process.pid}`;
			const first = await acquireTab(name, browser, { timeoutMs: 30_000, ownerSessionId: "session-frozpersist" });
			expect(first.tab.persist).toBe(false);
			expect(await freezeTabsForOwner("session-frozpersist")).toBe(1);
			expect(first.tab.frozen).toBe(true);

			// The resume must run while the tab is still managed; applying
			// `persist` first would gate the resume off and always throw.
			const second = await acquireTab(name, browser, {
				timeoutMs: 30_000,
				ownerSessionId: "session-frozpersist",
				persist: true,
			});
			expect(second.created).toBe(false);
			expect(second.tab).toBe(first.tab);
			expect(second.tab.frozen).toBe(false);
			expect(second.tab.persist).toBe(true);
		}, 120_000);

		it("closes a persist tab in omp's own Chromium when its session ends", async () => {
			const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
			if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
			const name = `settle-persist-end-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			await acquireTab(name, browser, {
				url,
				timeoutMs: 30_000,
				ownerSessionId: "session-persist-end",
				persist: true,
			});
			expect(await releaseTabsForOwner("session-persist-end", { kill: true })).toBe(1);
			expect((await browser.browser.pages()).some(page => page.url() === url)).toBe(false);
		}, 120_000);

		it("recreates a tab reused after eviction instead of resurrecting state", async () => {
			// Worker-tab release→recreate cannot run in this environment
			// (Bun worker re-spawn fails even on the clean tree); the
			// eviction→recreate shape is backend-independent — a missing
			// name always takes the create path — so pin it on cmux while
			// the worker half is covered by removal assertions above.
			mockCmuxSocket();
			// No pre-attached surface: each open mints an owned split, so
			// the two generations land on distinct targets.
			const cmux = await acquireBrowser(
				{ kind: "cmux", socketPath: "/tmp/omp-test-settle-recreate.sock" },
				{ cwd: "/tmp" },
			);
			const first = await acquireTab("settle-gone", cmux, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			expect(await releaseTabsForOwner("session-A", { kill: false })).toBe(1);
			expect(getTabsMapForTest().has("settle-gone")).toBe(false);

			const second = await acquireTab("settle-gone", cmux, { timeoutMs: 1_000, ownerSessionId: "session-A" });
			expect(second.created).toBe(true);
			expect(second.tab.targetId).not.toBe(first.tab.targetId);
			expect(second.tab.frozen).toBe(false);
			expect(second.tab.ownerSessionId).toBe("session-A");
		});

		it("revalidates candidates mid-drain: reuse during an earlier close is honored", async () => {
			const base = `settle-reval-${process.pid}`;
			const a = await acquireTab(`${base}-a`, browser, { timeoutMs: 30_000, ownerSessionId: "session-reval" });
			const b = await acquireTab(`${base}-b`, browser, { timeoutMs: 30_000, ownerSessionId: "session-reval" });
			const ancient = Date.now() - 3_600_000;
			a.tab.lastActivityAt = ancient;
			b.tab.lastActivityAt = ancient;

			const closing = releaseIdleTabsForOwner("session-reval", { idleMs: 60_000 });
			void closing.catch(() => undefined);
			// Refresh b synchronously in this same task: the touch provably
			// precedes the loop's second-iteration recheck, which runs only
			// after a's full worker teardown. Without the recheck, b would
			// close from the stale snapshot and this would return 2.
			await acquireTab(`${base}-b`, browser, { timeoutMs: 30_000, ownerSessionId: "session-reval" });
			expect(await closing).toBe(1);
			expect(getTabsMapForTest().has(`${base}-a`)).toBe(false);
			expect(getTabsMapForTest().has(`${base}-b`)).toBe(true);
		}, 120_000);

		it("does not re-arm when cancelled mid-sweep", async () => {
			const base = `settle-cancelsweep-${process.pid}`;
			const due = await acquireTab(`${base}-due`, browser, {
				timeoutMs: 30_000,
				ownerSessionId: "session-cancelsweep",
			});
			await acquireTab(`${base}-fresh`, browser, { timeoutMs: 30_000, ownerSessionId: "session-cancelsweep" });
			due.tab.lastActivityAt = Date.now() - 3_600_000;

			// Cancel strictly after the sweep entry takes its sequence
			// token, while the first close is still awaiting worker
			// teardown: the sweep completes, but no deadline may survive.
			const closing = releaseIdleTabsForOwner("session-cancelsweep", { idleMs: 60_000 });
			cancelIdleCloseForOwner("session-cancelsweep");
			expect(await closing).toBe(1);
			expect(getTabsMapForTest().has(`${base}-due`)).toBe(false);
			expect(getTabsMapForTest().has(`${base}-fresh`)).toBe(true);
			expect(hasIdleCloseTimerForTest("session-cancelsweep")).toBe(false);
		}, 120_000);
	});
});
