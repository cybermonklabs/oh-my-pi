import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Browser globals read inside page.evaluate callbacks; absent from bun-types.
declare const devicePixelRatio: number;
declare const window: { open(url: string, target: string, features: string): unknown };

import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	acquireBrowser,
	type BrowserHandle,
	holdBrowser,
	type PuppeteerBrowserHandle,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { ReadyInfo, WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	acquireTab,
	freezeTabsForOwner,
	getTab,
	initializeTabWorkerForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import type { CDPSession } from "puppeteer-core";
import { NodeWebSocketTransport } from "puppeteer-core/internal/node/NodeWebSocketTransport.js";
import { type RunClock, runClock, setRunClockForTest } from "@oh-my-pi/pi-coding-agent/tools/browser/run-clock";
import { chromiumAvailable, visibleBrowserAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
// Headful launches additionally need a display; `CHROMIUM_AVAILABLE` only
// checks headless CDP on Linux, which does not require an X server.
// Never open a desktop window during ordinary test runs; exercise this manual
// viewport smoke test only with OMP_TEST_VISIBLE_BROWSER=1.
const VISIBLE_BROWSER_AVAILABLE = process.env.OMP_TEST_VISIBLE_BROWSER === "1" && (await visibleBrowserAvailable());

// One headless Chromium for the file, held for its whole run: every test opens and closes its own tabs, and none
// changes the browser in a way another test reads.
let sharedHeadless: PuppeteerBrowserHandle | undefined;
/** How the shared Chromium ended and what it printed last, for the error of a test that loses it. */
let describeSharedChromium = (): string => "";

async function launchSharedHeadless(): Promise<void> {
	const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in launched)) throw new Error("Expected a Puppeteer browser");
	holdBrowser(launched);
	sharedHeadless = launched;
	const chromium = launched.browser.process();
	let stderrTail = "";
	chromium?.stderr?.on("data", (chunk: Buffer) => {
		stderrTail = (stderrTail + chunk.toString()).slice(-4_000);
	});
	describeSharedChromium = () => {
		const ended =
			chromium?.exitCode != null || chromium?.signalCode != null
				? `exited (code ${chromium.exitCode}, signal ${chromium.signalCode})`
				: "was still running, so only its CDP connection dropped";
		return `Chromium pid ${chromium?.pid} ${ended}. Its last stderr:\n${stderrTail || "(none)"}`;
	};
}

beforeAll(async () => {
	if (!CHROMIUM_AVAILABLE) return;
	await launchSharedHeadless();
});

/** Replace a shared browser that is gone, so one test that lost it does not fail every test after it. */
async function relaunchSharedHeadless(): Promise<void> {
	const lost = sharedHeadless;
	sharedHeadless = undefined;
	if (lost) await releaseBrowser(lost, { kill: true }).catch(() => undefined);
	await launchSharedHeadless();
}

beforeEach(async () => {
	// When a test times out, the runner kills the child processes left running, the shared Chromium included.
	if (sharedHeadless && !sharedHeadless.browser.connected) await relaunchSharedHeadless();
});

afterEach(async () => {
	vi.useRealTimers();
	if (!sharedHeadless || sharedHeadless.browser.connected) return;
	// The test that lost the shared browser fails here; the tests after it start on a new one.
	const lost = describeSharedChromium();
	await relaunchSharedHeadless();
	throw new Error(`The shared headless browser disconnected during this test. ${lost}`);
});

afterAll(async () => {
	if (sharedHeadless) await releaseBrowser(sharedHeadless, { kill: true });
});

/**
 * Each open, call and reattach these tests make carries a budget (`timeoutMs`) that the supervisor turns into
 * phase deadlines on this thread's clock, such as a third of it for a new tab worker to start. Tests that drive
 * the shared browser run this thread's clock fake and never move it, so a loaded host cannot spend a budget
 * before the step under test: each step waits on the browser's and the tab worker's own events. Tab workers run
 * on their own threads, on real clocks.
 */
function driveSupervisorClock(): void {
	beforeEach(() => {
		vi.useFakeTimers();
	});
}

function headless(): PuppeteerBrowserHandle {
	if (!sharedHeadless?.browser.connected) throw new Error("Expected the shared headless browser");
	return sharedHeadless;
}

class FakeStartupWorker {
	#errorHandlers = new Set<(error: Error) => void>();
	#messageHandlers = new Set<(msg: WorkerOutbound) => void>();
	readonly sent: WorkerInbound[] = [];
	readonly mode = "worker" as const;

	send(msg: WorkerInbound): void {
		this.sent.push(msg);
	}

	onMessage(handler: (msg: WorkerOutbound) => void): () => void {
		this.#messageHandlers.add(handler);
		return () => this.#messageHandlers.delete(handler);
	}

	onError(handler: (error: Error) => void): () => void {
		this.#errorHandlers.add(handler);
		return () => this.#errorHandlers.delete(handler);
	}

	onExit(): () => void {
		return () => {};
	}

	async terminate(): Promise<void> {}

	emitReady(info: ReadyInfo): void {
		for (const handler of this.#messageHandlers) handler({ type: "ready", info });
	}
	emitSetup(): void {
		for (const handler of this.#messageHandlers) handler({ type: "setup" });
	}

	emitInitFailed(error: { name: string; message: string; isToolError: boolean; isAbort: boolean }): void {
		for (const handler of this.#messageHandlers) handler({ type: "init-failed", error });
	}

	emitError(error: Error): void {
		for (const handler of this.#errorHandlers) handler(error);
	}
}

const initPayload = {
	mode: "headless" as const,
	browserWSEndpoint: "ws://127.0.0.1/devtools/browser/test",
	safeDir: "/tmp/omp-puppeteer",
	uploadDir: "/tmp/omp-uploads-test",
};

describe("browser tab worker startup", () => {
	it("surfaces worker startup errors instead of waiting for the generic init timeout", async () => {
		const worker = new FakeStartupWorker();
		const pending = initializeTabWorkerForTest(worker, initPayload, 1_000);

		worker.emitError(new Error("Cannot find tab-worker-entry.ts"));

		await expect(pending).rejects.toThrow("Tab worker failed during startup: Cannot find tab-worker-entry.ts");
		expect(worker.sent).toEqual([{ type: "init", payload: initPayload }]);
	});

	it("resolves with ready info when the worker sends setup before ready", async () => {
		const worker = new FakeStartupWorker();
		const info: ReadyInfo = {
			url: "about:blank",
			title: "Test",
			viewport: { width: 1280, height: 720 },
			targetId: "target-1",
		};
		const pending = initializeTabWorkerForTest(worker, initPayload, 1_000);

		worker.emitSetup();
		// The inline transport delivers messages on microtasks, so `ready` can
		// land in the same tick as `setup`; the single listener spanning both
		// phases must resolve it instead of dropping it.
		worker.emitReady(info);

		await expect(pending).resolves.toEqual(info);
	});

	it("surfaces a reported init failure that arrives after setup", async () => {
		const worker = new FakeStartupWorker();
		const pending = initializeTabWorkerForTest(worker, initPayload, 3_000);

		worker.emitSetup();
		// A fast `init-failed` that lands right behind `setup` — a `page.goto`
		// rejection without a macrotask boundary — must surface the real
		// failure instead of the generic init timeout.
		worker.emitInitFailed({ name: "Error", message: "connect failed", isToolError: false, isAbort: false });

		await expect(pending).rejects.toThrow("connect failed");
	});
});

describe("OMP-owned browser evaluation", () => {
	driveSupervisorClock();
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"adopts isolated element arguments into the main world without consuming caller handles",
		async () => {
			const browser = headless();
			const name = `handle-evaluate-${process.pid}`;
			const session = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
			} as unknown as ToolSession;
			try {
				await acquireTab(name, browser, {
					url: `data:text/html,${encodeURIComponent('<button id="first">First</button><button id="second">Second</button>')}`,
					timeoutMs: 30_000,
				});
				const result = await runInTab(name, {
					code: `
						await tab.evaluate("globalThis.__ompPageMarker = 'main-world'");
						const first = await tab.waitForSelector("#first");
						const second = await tab.waitForSelector("#second");
						if (!first || !second) throw new Error("Expected both buttons");

						const mainElement = await page.evaluateHandle(() => {
							//!world=main
							return document.querySelector("#first");
						});
						const mainObject = await page.evaluateHandle(() => {
							//!world=main
							return { value: 9 };
						});
						const plain = { asElement: "ordinary-data", nested: { value: 4 } };

						const evaluated = await tab.evaluate(
							(firstElement, secondElement, existingMainElement, existingMainObject, data) => ({
								marker: globalThis.__ompPageMarker,
								texts: [firstElement.textContent, secondElement.textContent],
								mainText: existingMainElement.textContent,
								mainValue: existingMainObject.value,
								plain: data,
							}),
							first,
							second,
							mainElement,
							mainObject,
							plain,
						);

						let callbackFailure = "";
						try {
							await tab.evaluate(() => {
								throw new Error("expected callback failure");
							}, first, second);
						} catch (error) {
							callbackFailure = error instanceof Error ? error.message : String(error);
						}

						const stringMarker = await tab.evaluate("globalThis.__ompPageMarker", first, second);
						const handlesAfterward = [
							await first.evaluate(element => element.textContent),
							await second.evaluate(element => element.textContent),
							await mainElement.evaluate(element => element.textContent),
							await mainObject.evaluate(object => object.value),
						];
						await Promise.all([first.dispose(), second.dispose(), mainElement.dispose(), mainObject.dispose()]);
						return { evaluated, callbackFailure, stringMarker, handlesAfterward };
					`,
					timeoutMs: 15_000,
					session,
				});
				expect(result.returnValue).toEqual({
					evaluated: {
						marker: "main-world",
						texts: ["First", "Second"],
						mainText: "First",
						mainValue: 9,
						plain: { asElement: "ordinary-data", nested: { value: 4 } },
					},
					callbackFailure: expect.stringContaining("expected callback failure"),
					stringMarker: "main-world",
					handlesAfterward: ["First", "Second", "First", 9],
				});
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"tells a caller running calls on one tab together to await each one or use one run",
		async () => {
			const browser = headless();
			const name = `parallel-calls-${process.pid}`;
			const session = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
			} as unknown as ToolSession;
			try {
				await acquireTab(name, browser, { url: `data:text/html,<title>${name}</title>`, timeoutMs: 30_000 });
				const results = await Promise.allSettled([
					runInTab(name, { code: "return await page.title();", timeoutMs: 10_000, session }),
					runInTab(name, { code: "return await page.title();", timeoutMs: 10_000, session }),
				]);
				expect(results[0]?.status).toBe("fulfilled");
				const refused = String(results[1]?.status === "rejected" ? results[1].reason : "");
				expect(refused).toContain("is busy");
				expect(refused).toContain("Await each call before starting the next");
				expect(refused).toContain("tab.run(");
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);
});

describe("OMP-owned browser input", () => {
	driveSupervisorClock();
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"clicks background tabs through selector, observed handle, and raw Puppeteer actions",
		async () => {
			const browser = headless();
			const name = `background-input-${process.pid}`;
			const session = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
			} as unknown as ToolSession;
			try {
				await acquireTab(name, browser, {
					url: `data:text/html,${encodeURIComponent("<button onclick=\"document.querySelector('output').textContent++\">Increment</button><output>0</output>")}`,
					timeoutMs: 30_000,
				});
				const foreground = await browser.browser.newPage();
				try {
					await foreground.bringToFront();
					const result = await runInTab(name, {
						code: `
							await tab.click("button");
							const observation = await tab.observe();
							await (await tab.id(observation.elements[0].id)).click();
							await page.click("button");
							return await page.$eval("output", element => element.textContent);
						`,
						timeoutMs: 15_000,
						session,
					});
					expect(result.returnValue).toBe("3");
				} finally {
					await foreground.close();
				}
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);
});

describe("visible OMP-owned browser tabs", () => {
	it.skipIf(!VISIBLE_BROWSER_AVAILABLE)(
		"creates independent pages without pinning the resizable window viewport",
		async () => {
			let browser: BrowserHandle | undefined;
			const names: string[] = [];
			try {
				browser = await acquireBrowser({ kind: "headless", headless: false }, { cwd: process.cwd() });
				if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");

				const firstName = `visible-owned-a-${process.pid}-${Math.random().toString(36).slice(2)}`;
				const firstUrl = `data:text/html,<title>${firstName}</title><main>first</main>`;
				const first = await acquireTab(firstName, browser, { url: firstUrl, timeoutMs: 30_000 });
				names.push(firstName);

				// Shared broker launches use --no-startup-window. Mirror that
				// OMP-owned-only target set, but only after the owned page exists:
				// a headful Chromium quits when its last window closes, so closing
				// every page first would kill the browser this test still needs.
				for (const page of await browser.browser.pages()) {
					if (page.url() !== firstUrl) await page.close();
				}
				const remaining = await browser.browser.pages();
				expect(remaining.map(page => page.url())).toEqual([firstUrl]);
				const firstPage = remaining[0];
				if (!firstPage) throw new Error("Expected the first managed page");

				const before = await firstPage.evaluate(() => ({ width: innerWidth, height: innerHeight }));
				const client = await firstPage.createCDPSession();
				const { windowId } = await client.send("Browser.getWindowForTarget");
				await client.send("Browser.setWindowBounds", { windowId, bounds: { width: 1700, height: 1000 } });
				const after = await firstPage.evaluate(() => ({ width: innerWidth, height: innerHeight }));
				expect(after.width).toBeGreaterThan(before.width + 100);
				expect(after.height).toBeGreaterThan(before.height + 100);

				const secondName = `visible-owned-b-${process.pid}-${Math.random().toString(36).slice(2)}`;
				const secondUrl = `data:text/html,<title>${secondName}</title><main>second</main>`;
				const second = await acquireTab(secondName, browser, { url: secondUrl, timeoutMs: 30_000 });
				names.push(secondName);
				expect(second.tab.targetId).not.toBe(first.tab.targetId);
				expect(firstPage.url()).toBe(firstUrl);
			} finally {
				for (const name of names.reverse()) await releaseTab(name, { kill: true });
				if (browser && "browser" in browser && browser.browser.connected) {
					await releaseBrowser(browser, { kill: true });
				}
			}
		},
		45_000,
	);
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"keeps deterministic viewport emulation for hidden launches",
		async () => {
			const browser = headless();
			const name = `hidden-viewport-${process.pid}-${Math.random().toString(36).slice(2)}`;
			try {
				const url = `data:text/html,<title>${name}</title><main>hidden</main>`;
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				const page = (await browser.browser.pages()).find(candidate => candidate.url() === url);
				if (!page) throw new Error("Expected the managed hidden page");
				expect(
					await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio })),
				).toEqual({ width: 1365, height: 768, dpr: 1.25 });
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);
});

describe("browser tabs whose renderer crashed", () => {
	driveSupervisorClock();
	const session = {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
	} as unknown as ToolSession;

	/** Watch the page at `url` over a CDP session of the test's own; `crashed` resolves once Chromium reports its renderer died. */
	async function watchRenderer(
		browser: PuppeteerBrowserHandle,
		url: string,
	): Promise<{ client: CDPSession; crashed: Promise<void> }> {
		const target = await browser.browser.waitForTarget(candidate => candidate.url() === url, { timeout: 5_000 });
		const client = await target.createCDPSession();
		const crashed = Promise.withResolvers<void>();
		client.once("Inspector.targetCrashed", () => crashed.resolve());
		await client.send("Inspector.enable");
		return { client, crashed: crashed.promise };
	}

	/** Kill the page's renderer; resolves once Chromium reports the crash. */
	async function crashRenderer(browser: PuppeteerBrowserHandle, url: string): Promise<void> {
		const { client, crashed } = await watchRenderer(browser, url);
		// Page.crash never answers: the renderer it would answer from is gone.
		void client.send("Page.crash").catch(() => undefined);
		await crashed;
	}

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"fails a call on a tab whose renderer crashed while idle at once, with the page reloaded for the next",
		async () => {
			const browser = headless();
			const name = `crashed-idle-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			try {
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				await crashRenderer(browser, url);
				const failure = await runInTab(name, {
					code: "return await page.title();",
					timeoutMs: 10_000,
					session,
				}).catch((error: unknown) => error);
				expect(String(failure)).toContain("Browser tab's renderer");
				expect(String(failure)).toContain("its page reloaded");
				const next = await runInTab(name, { code: "return await page.title();", timeoutMs: 10_000, session });
				expect(next.returnValue).toBe(name);
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"fails the call in flight when the renderer crashes under it",
		async () => {
			const browser = headless();
			const name = `crashed-in-flight-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			try {
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				// The crash lands once the call's evaluation runs in the page: a crash before it is a crash before the call.
				const { client, crashed } = await watchRenderer(browser, url);
				const marker = `in-flight-${process.pid}`;
				const inFlight = Promise.withResolvers<void>();
				client.on("Runtime.consoleAPICalled", event => {
					if (event.args[0]?.value === marker) inFlight.resolve();
				});
				await client.send("Runtime.enable");
				const stalled = runInTab(name, {
					code: `return await page.evaluate(() => { console.log(${JSON.stringify(marker)}); return new Promise(() => {}); });`,
					timeoutMs: 10_000,
					session,
				}).catch((error: unknown) => error);
				await inFlight.promise;
				// Page.crash never answers: the renderer it would answer from is gone.
				void client.send("Page.crash").catch(() => undefined);
				await crashed;
				const failure = String(await stalled);
				expect(failure).toContain("Browser tab's renderer crashed during this run");
				expect(failure).toContain("its page reloaded");
				const next = await runInTab(name, { code: "return await page.title();", timeoutMs: 10_000, session });
				expect(next.returnValue).toBe(name);
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"keeps a crashed tab busy while the failing call reloads it",
		async () => {
			const browser = headless();
			const name = `crashed-busy-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			try {
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				const tab = getTab(name);
				if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
				await crashRenderer(browser, url);
				const crashedWorker = tab.worker;
				const terminate = crashedWorker.terminate.bind(crashedWorker);
				const recycling = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				// The recycle terminates the crashed page's worker before starting a new one: hold it there.
				const terminateSpy = spyOn(crashedWorker, "terminate").mockImplementation(async () => {
					await terminate();
					recycling.resolve();
					await resume.promise;
				});
				try {
					const failure = runInTab(name, { code: "return 1;", timeoutMs: 10_000, session }).catch(
						(error: unknown) => error,
					);
					await recycling.promise;
					const sibling = await runInTab(name, { code: "return 2;", timeoutMs: 10_000, session }).catch(
						(error: unknown) => error,
					);
					expect(String(sibling)).toContain("is busy");
					resume.resolve();
					expect(String(await failure)).toContain("its page reloaded");
				} finally {
					resume.resolve();
					terminateSpy.mockRestore();
				}
				const next = await runInTab(name, { code: "return await page.title();", timeoutMs: 10_000, session });
				expect(next.returnValue).toBe(name);
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"closes a tab whose page crashes again as it reloads",
		async () => {
			const browser = headless();
			const name = `crashed-on-load-${process.pid}`;
			try {
				const url = `data:text/html,<title>${name}</title>`;
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				const { client } = await watchRenderer(browser, url);
				// chrome://crash kills the renderer on every load, so reattaching cannot bring the page back. The call
				// fails the same way whether the crash lands under it or just before it.
				const failure = runInTab(name, { code: "await wait(5_000);", timeoutMs: 10_000, session }).catch(
					(error: unknown) => error,
				);
				void client.send("Page.navigate", { url: "chrome://crash" }).catch(() => undefined);
				// The failure names why the tab was not reattached: the page crashed again as the new worker attached.
				expect(String(await failure)).toContain(
					"the tab could not be reattached and was closed (Browser tab's renderer crashed while the tab was starting)",
				);
				expect(getTab(name)).toBeUndefined();
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"answers a run whose page crashes as its result is put together",
		async () => {
			const browser = headless();
			const name = `crashed-late-${process.pid}`;
			try {
				await acquireTab(name, browser, { url: `data:text/html,<title>${name}</title>`, timeoutMs: 30_000 });
				// The run returns while its navigation is still under way; the crash lands while the worker reads the
				// page's title for the result, or after the result went out, when the next call meets it.
				const first = await runInTab(name, {
					code: 'void page.goto("chrome://crash").catch(() => undefined);',
					timeoutMs: 10_000,
					session,
				}).catch((error: unknown) => error);
				const outcome = getTab(name)
					? await runInTab(name, { code: "return 1;", timeoutMs: 10_000, session }).catch(
							(error: unknown) => error,
						)
					: first;
				expect(String(outcome)).toContain("the tab could not be reattached and was closed");
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"brings back a settle-frozen tab whose renderer crashed",
		async () => {
			const browser = headless();
			const name = `crashed-frozen-${process.pid}`;
			const owner = `crashed-frozen-owner-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			try {
				await acquireTab(name, browser, { url, timeoutMs: 30_000, ownerSessionId: owner });
				expect(await freezeTabsForOwner(owner)).toBe(1);
				await crashRenderer(browser, url);
				const failure = await runInTab(name, { code: "return 1;", timeoutMs: 10_000, session }).catch(
					(error: unknown) => error,
				);
				expect(String(failure)).toContain("its page reloaded");
				const result = await runInTab(name, {
					code: "await page.evaluate(() => new Promise(requestAnimationFrame)); return await page.title();",
					timeoutMs: 10_000,
					session,
				});
				expect(result.returnValue).toBe(name);
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"reports the reload when an open navigates a tab whose renderer crashed",
		async () => {
			const browser = headless();
			const name = `crashed-reopen-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			try {
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				await crashRenderer(browser, url);
				const reopened = await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				expect(reopened.created).toBe(false);
				expect(reopened.note).toContain("This tab's renderer had crashed");
				expect(reopened.tab.info.title).toBe(name);
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);

	type RunResult = Extract<WorkerOutbound, { type: "result" }>;
	/** A test's view of a worker core's CDP connection. */
	interface CdpTap {
		/** Each message the browser sends the core; `deliver` hands it to the core, now or later. */
		receive(message: string, deliver: (message: string) => void): void;
		/** Each command the core sends; `send` puts it on the connection. */
		send(message: string, send: (message: string) => void): void;
	}

	/** One run's budget: `timeoutMs` counts from `deadline`, as the supervisor's dispatch stamps it; see `startTappedCore`. */
	interface TappedRun {
		timeoutMs?: number;
		deadline?: number;
		reportedTimeoutMs?: number;
	}

	/**
	 * Start a tab worker core in this realm, on the shared browser, with its CDP connection seen through `tap`, and
	 * navigate its page to `url`. The supervisor terminates the worker of a crashed page, as `dispose` does; the page
	 * is closed over the test's own connection, which does not wait on the core. A run's budget counts from `deadline`,
	 * on this thread's run clock, as the supervisor's dispatch stamps it: by default, `timeoutMs` from now. The core is an
	 * inline one unless `isolated` (a core on a tab worker thread of its own, which counts its budget from arrival).
	 */
	async function startTappedCore(
		browser: PuppeteerBrowserHandle,
		url: string,
		tap: CdpTap,
		options: { isolated?: boolean } = {},
	): Promise<{ run(id: string, code: string, budget?: TappedRun): Promise<RunResult>; dispose(): Promise<void> }> {
		const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tapped-core-"));
		const outcome = Promise.withResolvers<Extract<WorkerOutbound, { type: "ready" | "init-failed" }>>();
		const results = new Map<string, PromiseWithResolvers<RunResult>>();
		let receive!: (message: WorkerInbound) => void;
		const core = new WorkerCore(
			{
				send(message) {
					if (message.type === "ready" || message.type === "init-failed") outcome.resolve(message);
					if (message.type === "result") results.get(message.id)?.resolve(message);
				},
				onMessage(handler) {
					receive = handler;
					return () => {};
				},
				close() {},
			},
			options.isolated ?? false,
		);
		let targetId: string | undefined;
		const dispose = async (): Promise<void> => {
			core.terminate();
			if (targetId && browser.browser.connected) {
				// A browser lost here fails the test in afterEach; its close must not hide the test's own failure.
				const session = await browser.browser
					.target()
					.createCDPSession()
					.catch(() => undefined);
				await session?.send("Target.closeTarget", { targetId }).catch(() => undefined);
				await session?.detach().catch(() => undefined);
			}
			fs.rmSync(uploadDir, { recursive: true, force: true });
		};
		const run = (id: string, code: string, budget: TappedRun = {}): Promise<RunResult> => {
			const timeoutMs = budget.timeoutMs ?? 10_000;
			const deadline = budget.deadline ?? runClock().now() + timeoutMs;
			const result = Promise.withResolvers<RunResult>();
			results.set(id, result);
			receive({
				type: "run",
				id,
				name: "tapped-core",
				code,
				timeoutMs,
				reportedTimeoutMs: budget.reportedTimeoutMs,
				deadline,
				session: { cwd: process.cwd() },
			});
			return result.promise;
		};
		// The core's is the one connection opened while `create` is replaced.
		const create = NodeWebSocketTransport.create;
		NodeWebSocketTransport.create = async (endpoint, headers) => {
			const transport = await create.call(NodeWebSocketTransport, endpoint, headers);
			const send = transport.send.bind(transport);
			transport.send = message => tap.send(message, send);
			let deliver: ((message: string) => void) | undefined;
			const receiveMessage = (data: unknown): void => tap.receive(String(data), message => deliver?.(message));
			Object.defineProperty(transport, "onmessage", {
				configurable: true,
				get: () => (deliver ? receiveMessage : undefined),
				set: (handler: ((message: string) => void) | undefined) => {
					deliver = handler;
				},
			});
			return transport;
		};
		try {
			receive({
				type: "init",
				payload: { mode: "headless", browserWSEndpoint: browser.wsEndpoint, safeDir: getPuppeteerDir(), uploadDir },
			});
			const ready = await outcome.promise;
			if (ready.type !== "ready") throw new Error(`Expected the worker core to start: ${ready.error.message}`);
			targetId = ready.info.targetId;
			NodeWebSocketTransport.create = create;
			const navigated = await run("navigate", `await tab.goto(${JSON.stringify(url)});`);
			if (!navigated.ok) throw new Error(`Expected the worker core to navigate: ${navigated.error.message}`);
		} catch (error) {
			NodeWebSocketTransport.create = create;
			await dispose();
			throw error;
		}
		return { run, dispose };
	}

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"refuses a run that reaches the tab worker before its page's crash report, without navigating the dead page",
		async () => {
			// Chromium's crash report reaches the core's connection either before the run reaches the core or after; the
			// first case, a busy worker thread reading the run before its socket, is forced by holding the report back
			// until the core sends a command for the run. A navigation sent while the report is unread reaches Chromium
			// while it is still handling the crash, which can end the browser process (SIGTRAP, sami checks run
			// 50455339309).
			vi.useRealTimers();
			const browser = headless();
			const url = `data:text/html,<title>crashed-unread-${process.pid}</title>`;
			// From `armed` on, every command the core sends after the run reached it is recorded until it reads the crash
			// report. A report that arrives before any such command waits, with every browser message after it, until
			// the next one.
			let armed = false;
			let runSent = false;
			let crashRead = false;
			let holding = false;
			const held: Array<() => void> = [];
			const sentWhileUnread: string[] = [];
			const core = await startTappedCore(browser, url, {
				receive(message, deliver) {
					const pass = (): void => {
						if (armed && message.includes('"Inspector.targetCrashed"')) crashRead = true;
						deliver(message);
					};
					const noCommandYet = !runSent || sentWhileUnread.length === 0;
					if (armed && !crashRead && noCommandYet && message.includes('"Inspector.targetCrashed"')) holding = true;
					if (holding) held.push(pass);
					else pass();
				},
				send(message, send) {
					send(message);
					if (!runSent || crashRead) return;
					sentWhileUnread.push(String((JSON.parse(message) as { method?: string }).method));
					if (!holding) return;
					queueMicrotask(() => {
						holding = false;
						for (const pass of held.splice(0)) pass();
					});
				},
			});
			try {
				armed = true;
				await crashRenderer(browser, url);
				runSent = true;
				const refused = await core.run("after-crash", `await tab.goto(${JSON.stringify(url)});`);
				expect(refused.ok ? "ran" : refused.error.message).toBe(
					"Browser tab's renderer had crashed before this run, so its code did not run",
				);
				expect(sentWhileUnread).not.toContain("Page.navigate");
			} finally {
				await core.dispose();
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"times out a run whose browser never answers before its code starts, on a tab worker thread, as a run whose code stalled",
		async () => {
			// The supervisor reattaches a tab whose run reports "Browser code execution timed out after"; a run that ends
			// as a bare abort instead leaves a tab on a browser that answers nothing. On a core of its own thread, only the
			// browser can stall the read of the page's reports.
			vi.useRealTimers();
			const browser = headless();
			const url = `data:text/html,<title>unanswered-${process.pid}</title>`;
			let wedged = false;
			const core = await startTappedCore(
				browser,
				url,
				{
					receive: (message, deliver) => deliver(message),
					send(message, send) {
						if (!wedged) send(message);
					},
				},
				{ isolated: true },
			);
			try {
				wedged = true;
				const result = await core.run("wedged", "return 1;", { timeoutMs: 300 });
				expect(result.ok ? "ran" : result.error.message).toStartWith(
					"Browser code execution timed out after 300ms",
				);
			} finally {
				await core.dispose();
			}
		},
		45_000,
	);

	/** A run clock that moves only when the test advances it. */
	function manualRunClock(): { clock: RunClock; advance(ms: number): void } {
		let now = performance.now();
		const timers: { at: number; fn: () => void; done: boolean }[] = [];
		const setTimer = (fn: () => void, ms: number): (() => void) => {
			const timer = { at: now + Math.max(0, ms), fn, done: false };
			timers.push(timer);
			return () => {
				timer.done = true;
			};
		};
		return {
			clock: {
				now: () => now,
				timeout: ms => {
					const controller = new AbortController();
					setTimer(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
					return controller.signal;
				},
				setTimer,
			},
			advance(ms) {
				now += ms;
				for (const timer of timers.filter(entry => !entry.done && entry.at <= now).sort((a, b) => a.at - b.at)) {
					timer.done = true;
					timer.fn();
				}
			},
		};
	}

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"starts a run that waited behind one cut off while it read its page's reports as soon as that run ends",
		async () => {
			// The first run's Inspector.enable never reaches Chromium, and its budget runs out on a clock the test moves.
			// The second run arrives in that same turn, while the first is cut off but has not ended, so it waits for the
			// first run to finish. It must start as soon as the first run answers, not at the end of its own budget.
			vi.useRealTimers();
			const browser = headless();
			const url = `data:text/html,<title>queued-behind-barrier-${process.pid}</title>`;
			let dropNextEnable = false;
			const enableDropped = Promise.withResolvers<void>();
			let enablesSent = 0;
			const core = await startTappedCore(browser, url, {
				receive: (message, deliver) => deliver(message),
				send(message, send) {
					if ((JSON.parse(message) as { method?: string }).method === "Inspector.enable") {
						if (dropNextEnable) {
							dropNextEnable = false;
							enableDropped.resolve();
							return;
						}
						enablesSent++;
					}
					send(message);
				},
			});
			const clock = manualRunClock();
			setRunClockForTest(clock.clock);
			try {
				enablesSent = 0;
				dropNextEnable = true;
				const first = core.run("cut-off", "return 1;", { timeoutMs: 300 });
				await enableDropped.promise;
				clock.advance(300);
				const second = core.run("queued", "return 1 + 1;", { timeoutMs: 30_000 });
				const firstResult = await first;
				expect(firstResult.ok ? "ran" : firstResult.error.message).toStartWith(
					"Browser code did not start within its 300ms budget",
				);
				// Every step from the first run's answer to the second run's Inspector.enable is a microtask.
				await new Promise<void>(resolve => setImmediate(resolve));
				expect(enablesSent).toBe(1);
				const secondResult = await second;
				expect(secondResult.ok ? secondResult.payload.returnValue : secondResult.error.message).toBe(2);
			} finally {
				// A run still waiting ends with its budget.
				clock.advance(60_000);
				setRunClockForTest(undefined);
				await core.dispose();
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"fails a run delivered to an inline tab worker past its deadline as not started, without asking Chromium",
		async () => {
			// The supervisor keeps an inline tab whose run says its code did not start, and reattaches one whose run
			// "timed out": a run whose budget ran out before it reached the worker ran nothing on the page.
			vi.useRealTimers();
			const browser = headless();
			const url = `data:text/html,<title>delivered-late-${process.pid}</title>`;
			let armed = false;
			const sent: string[] = [];
			const core = await startTappedCore(browser, url, {
				receive: (message, deliver) => deliver(message),
				send(message, send) {
					if (armed) sent.push(String((JSON.parse(message) as { method?: string }).method));
					send(message);
				},
			});
			try {
				armed = true;
				const late = await core.run("late", "return 1;", { timeoutMs: 300, deadline: runClock().now() - 1 });
				expect(late.ok ? "ran" : late.error.message).toStartWith(
					"Browser code did not start within its 300ms budget",
				);
				expect(sent).not.toContain("Inspector.enable");
			} finally {
				await core.dispose();
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"answers a run whose budget runs out while an inline tab worker reads its page's reports as not started",
		async () => {
			// An inline core shares the host's thread: a host stall after Inspector.enable is sent brings the run's timer
			// and Chromium's reply due together. Here the timer comes first: the reply is held until the budget is spent.
			// None of the run's code ran, so it says so, and the supervisor keeps the tab ("timed out" would kill it).
			vi.useRealTimers();
			const browser = headless();
			const url = `data:text/html,<title>stalled-on-reports-${process.pid}</title>`;
			let armed = false;
			let enableId: number | undefined;
			const replyHeld = Promise.withResolvers<void>();
			let releaseReply: (() => void) | undefined;
			const core = await startTappedCore(browser, url, {
				receive(message, deliver) {
					if (enableId !== undefined && (JSON.parse(message) as { id?: number }).id === enableId) {
						enableId = undefined;
						releaseReply = () => deliver(message);
						replyHeld.resolve();
						return;
					}
					deliver(message);
				},
				send(message, send) {
					const command = JSON.parse(message) as { id?: number; method?: string };
					if (armed && command.method === "Inspector.enable") {
						armed = false;
						enableId = command.id;
					}
					send(message);
				},
			});
			const clock = manualRunClock();
			setRunClockForTest(clock.clock);
			try {
				armed = true;
				const stalled = core.run("stalled", "return 1;", { timeoutMs: 300 });
				await replyHeld.promise;
				clock.advance(300);
				const result = await stalled;
				expect(result.ok ? "ran" : result.error.message).toStartWith(
					"Browser code did not start within its 300ms budget",
				);
			} finally {
				releaseReply?.();
				clock.advance(60_000);
				setRunClockForTest(undefined);
				await core.dispose();
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"reports the timeout the caller asked for when a run whose budget a resume shortened was delivered late",
		async () => {
			// The supervisor dispatches what a resume left of a 2,000 ms call as its budget (`timeoutMs`), with the
			// caller's timeout as `reportedTimeoutMs`. A run that did not start reports the caller's.
			vi.useRealTimers();
			const browser = headless();
			const url = `data:text/html,<title>late-shortened-${process.pid}</title>`;
			const core = await startTappedCore(browser, url, {
				receive: (message, deliver) => deliver(message),
				send: (message, send) => send(message),
			});
			try {
				const late = await core.run("late-shortened", "return 1;", {
					timeoutMs: 1_400,
					reportedTimeoutMs: 2_000,
					deadline: runClock().now() - 1,
				});
				expect(late.ok ? "ran" : late.error.message).toStartWith(
					"Browser code did not start within its 2000ms budget",
				);
			} finally {
				await core.dispose();
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"takes the next run when the answer to a run that ended before its code could not be sent",
		async () => {
			// The run is ended before its code (delivered past its deadline) and sending its answer throws: the core must
			// still let the next run take the tab, not leave it waiting for the first run's cleanup until its own budget.
			// The throw ends that run's handler as a rejection nobody awaits, which fails any test in this process, so
			// the core runs in a child process on the shared browser; the child counts that rejection.
			vi.useRealTimers();
			const browser = headless();
			const workerModule = Bun.resolveSync("@oh-my-pi/pi-coding-agent/tools/browser/tab-worker", import.meta.dir);
			const clockModule = Bun.resolveSync("@oh-my-pi/pi-coding-agent/tools/browser/run-clock", import.meta.dir);
			const script = `
				import { WorkerCore } from ${JSON.stringify(workerModule)};
				import { runClock } from ${JSON.stringify(clockModule)};
				import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
				const sendFailure = new Error("the test's transport refused this answer");
				const otherRejections = [];
				let refusedRejections = 0;
				process.on("unhandledRejection", reason => {
					if (reason === sendFailure) refusedRejections++;
					else otherRejections.push(String(reason));
				});
				const waiting = new Map();
				let receive;
				const core = new WorkerCore(
					{
						send(message) {
							if (message.type === "result" && message.id === "unanswerable") throw sendFailure;
							waiting.get(message.type === "result" ? message.id : message.type)?.(message);
						},
						onMessage(handler) {
							receive = handler;
							return () => {};
						},
						close() {},
					},
					false,
				);
				const answer = key => new Promise(resolve => waiting.set(key, resolve));
				const run = (id, code, timeoutMs, deadline) => {
					const result = answer(id);
					receive({ type: "run", id, name: "answer-throws", code, timeoutMs, deadline, session: { cwd: process.cwd() } });
					return result;
				};
				const ready = Promise.race([answer("ready"), answer("init-failed")]);
				receive({
					type: "init",
					payload: {
						mode: "headless",
						browserWSEndpoint: ${JSON.stringify(browser.wsEndpoint)},
						safeDir: getPuppeteerDir(),
						uploadDir: process.env.UPLOAD_DIR,
					},
				});
				const started = await ready;
				if (started.type !== "ready") throw new Error("worker core did not start: " + started.error.message);
				// The first run's answer throws on delivery. Left waiting on the first run's cleanup, the second is refused as
				// busy, or answers at its own budget's end that it did not start.
				void run("unanswerable", "return 1;", 300, runClock().now() - 1);
				const next = await run("next", "return 1 + 1;", 10_000, runClock().now() + 10_000);
				// A rejection nobody awaited is reported once the microtasks of its turn have run: one turn later.
				await new Promise(resolve => setImmediate(resolve));
				const report = JSON.stringify({
					targetId: started.info.targetId,
					next: next.ok ? next.payload.returnValue : next.error.message,
					refusedRejections,
					otherRejections,
				});
				// Written before the exit, which would drop output still buffered for the pipe.
				await Bun.write(Bun.stdout, report + "\\n");
				core.terminate();
				process.exit(0);
			`;
			const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-answer-throws-"));
			let targetId: string | undefined;
			try {
				const proc = Bun.spawn([process.execPath, "-e", script], {
					cwd: import.meta.dir,
					env: { ...process.env, UPLOAD_DIR: uploadDir },
					stdout: "pipe",
					stderr: "pipe",
				});
				const [exitCode, stdout, stderr] = await Promise.all([
					proc.exited,
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
				]);
				const line = stdout.trim().split("\n").at(-1) ?? "";
				// The child's stderr is shown when it failed or reported nothing.
				expect({ exitCode, stderr: exitCode === 0 && line ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
				const report = JSON.parse(line) as {
					targetId: string;
					next: unknown;
					refusedRejections: number;
					otherRejections: string[];
				};
				targetId = report.targetId;
				expect({ next: report.next, refused: report.refusedRejections, others: report.otherRejections }).toEqual({
					next: 2,
					refused: 1,
					others: [],
				});
			} finally {
				if (targetId && browser.browser.connected) {
					const session = await browser.browser
						.target()
						.createCDPSession()
						.catch(() => undefined);
					await session?.send("Target.closeTarget", { targetId }).catch(() => undefined);
					await session?.detach().catch(() => undefined);
				}
				fs.rmSync(uploadDir, { recursive: true, force: true });
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"leaves a tab closed while its crashed page is being reattached closed",
		async () => {
			// Adopting a connected browser's page polls its frames on this thread's clock: the clock is driven only
			// from the crash on, which is where the reattach's budget starts.
			vi.useRealTimers();
			const launched = headless();
			const name = `crashed-closed-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			const userPage = await launched.browser.newPage();
			try {
				await userPage.goto(url);
				// A connected tab: closing it leaves the page there for a reattach to find.
				const connected = await acquireBrowser(
					{ kind: "connected", cdpUrl: `http://${new URL(launched.wsEndpoint).host}` },
					{ cwd: process.cwd() },
				);
				await acquireTab(name, connected, { target: url, timeoutMs: 30_000 });
				vi.useFakeTimers();
				const tab = getTab(name);
				if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
				await crashRenderer(launched, url);
				const crashedWorker = tab.worker;
				const terminate = crashedWorker.terminate.bind(crashedWorker);
				let released: Promise<boolean> | undefined;
				const terminateSpy = spyOn(crashedWorker, "terminate").mockImplementation(async () => {
					// The close below terminates the worker too; that call only terminates.
					if (released) return await terminate();
					// The reattach terminates the crashed page's worker before starting a new one: close the tab right
					// then, while that worker can still answer the close. A terminated worker cannot, and the release
					// would wait out the supervisor's grace for its answer on the clock this test holds still.
					released = releaseTab(name, { kill: false });
					await released;
					await terminate();
				});
				try {
					const outcome = await runInTab(name, { code: "return 1;", timeoutMs: 10_000, session }).catch(
						(error: unknown) => error,
					);
					await released;
					expect(String(outcome)).toContain("was closed");
					expect(tab.state).toBe("dead");
					expect(tab.worker).toBe(crashedWorker);
				} finally {
					terminateSpy.mockRestore();
				}
			} finally {
				await releaseTab(name, { kill: false });
				await userPage.close().catch(() => undefined);
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"leaves a tab reopened under the same name alone when the closed one's reattach fails",
		async () => {
			const browser = headless();
			const name = `crashed-reopened-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			try {
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				const tab = getTab(name);
				if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
				await crashRenderer(browser, url);
				const crashedWorker = tab.worker;
				const terminate = crashedWorker.terminate.bind(crashedWorker);
				let reopening = false;
				// The reattach terminates the crashed page's worker first: close the tab (its page goes with it) and open
				// a new one under the same name right then, so the reattach finds no page. The close comes first, while
				// that worker can still answer it (as in the test above), and terminates the worker itself.
				const terminateSpy = spyOn(crashedWorker, "terminate").mockImplementation(async () => {
					if (reopening) return await terminate();
					reopening = true;
					await releaseTab(name, { kill: true });
					await acquireTab(name, browser, { url: `data:text/html,<title>${name}-new</title>`, timeoutMs: 30_000 });
					await terminate();
				});
				try {
					const outcome = await runInTab(name, { code: "return 1;", timeoutMs: 10_000, session }).catch(
						(error: unknown) => error,
					);
					expect(String(outcome)).toContain("was closed");
				} finally {
					terminateSpy.mockRestore();
				}
				const replacement = getTab(name);
				expect(replacement).not.toBe(tab);
				expect(replacement?.state).toBe("alive");
				const next = await runInTab(name, { code: "return await page.title();", timeoutMs: 10_000, session });
				expect(next.returnValue).toBe(`${name}-new`);
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"reattaches to a page Puppeteer has not listed yet because its URL is still empty",
		async () => {
			const loadGate = Promise.withResolvers<void>();
			const server = Bun.serve({
				port: 0,
				fetch: async () => {
					await loadGate.promise;
					return new Response("<title>late-commit</title>", { headers: { "content-type": "text/html" } });
				},
			});
			const browser = headless();
			const name = `crashed-unlisted-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			const opener = await browser.browser.newPage();
			try {
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				const tab = getTab(name);
				if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
				// A crashed page revived by the reattach reports an empty URL for a moment, and Puppeteer lists no
				// page until its URL is set. A popup whose first load has not committed stays in that state on demand,
				// so the reattach here is pointed at one.
				const watcher = await browser.browser.target().createCDPSession();
				await watcher.send("Target.setDiscoverTargets", { discover: true });
				const popupCreated = Promise.withResolvers<string>();
				watcher.on("Target.targetCreated", event => {
					if (event.targetInfo.type === "page" && event.targetInfo.url === "")
						popupCreated.resolve(event.targetInfo.targetId);
				});
				await opener.evaluate(
					popupUrl => void window.open(popupUrl, "_blank", "noopener"),
					`http://127.0.0.1:${server.port}/popup`,
				);
				const popupId = await popupCreated.promise;
				await watcher.detach();
				await crashRenderer(browser, url);
				tab.targetId = popupId;
				// Commit the popup's load only after the new worker has looked the target up. The worker lists
				// Puppeteer's targets in the same turn it reports `setup`, so that report releases the load.
				const RealWorker = globalThis.Worker;
				globalThis.Worker = class SetupReportingWorker extends RealWorker {
					constructor(...args: ConstructorParameters<typeof Worker>) {
						super(...args);
						this.addEventListener("message", event => {
							if ((event.data as WorkerOutbound).type === "setup") loadGate.resolve();
						});
					}
				};
				let failure: unknown;
				try {
					failure = await runInTab(name, { code: "return 1;", timeoutMs: 10_000, session }).catch(
						(error: unknown) => error,
					);
				} finally {
					globalThis.Worker = RealWorker;
				}
				expect(String(failure)).toContain("its page reloaded");
				// The worker that looked the page up adopted it; an inline fallback would retry after the load committed.
				expect(getTab(name)).toMatchObject({ worker: { mode: "worker" } });
				const next = await runInTab(name, { code: "return await page.title();", timeoutMs: 10_000, session });
				expect(next.returnValue).toBe("late-commit");
			} finally {
				await releaseTab(name, { kill: true });
				await opener.close().catch(() => undefined);
				server.stop(true);
			}
		},
		45_000,
	);

	it.skipIf(!CHROMIUM_AVAILABLE)(
		"closes a reattached headless tab's page when the tab is released",
		async () => {
			const browser = headless();
			const name = `crashed-released-${process.pid}`;
			const url = `data:text/html,<title>${name}</title>`;
			try {
				await acquireTab(name, browser, { url, timeoutMs: 30_000 });
				const tab = getTab(name);
				if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
				const targetId = tab.targetId;
				await crashRenderer(browser, url);
				const failure = await runInTab(name, { code: "return 1;", timeoutMs: 10_000, session }).catch(
					(error: unknown) => error,
				);
				expect(String(failure)).toContain("its page reloaded");
				await releaseTab(name, { kill: false });
				const watcher = await browser.browser.target().createCDPSession();
				const { targetInfos } = await watcher.send("Target.getTargets");
				await watcher.detach();
				expect(targetInfos.map(info => info.targetId)).not.toContain(targetId);
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);
});

describe("closing an OMP-owned page", () => {
	driveSupervisorClock();
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"closes the page by id when its worker reports closed without closing it",
		async () => {
			const browser = headless();
			const name = `unconfirmed-close-${process.pid}`;
			try {
				await acquireTab(name, browser, { timeoutMs: 30_000 });
				const tab = getTab(name);
				if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
				const targetId = tab.targetId;
				// A worker whose page close failed (its CDP socket broke) still answers `closed`.
				const handlers = new Set<(msg: WorkerOutbound) => void>();
				const subscribe = tab.worker.onMessage.bind(tab.worker);
				spyOn(tab.worker, "onMessage").mockImplementation(handler => {
					handlers.add(handler);
					const unsubscribe = subscribe(handler);
					return () => {
						handlers.delete(handler);
						unsubscribe();
					};
				});
				const send = tab.worker.send.bind(tab.worker);
				spyOn(tab.worker, "send").mockImplementation((msg, transfer) => {
					if (msg.type !== "close") return send(msg, transfer);
					queueMicrotask(() => {
						for (const handler of handlers) handler({ type: "closed" });
					});
				});
				await releaseTab(name, { kill: false });
				const watcher = await browser.browser.target().createCDPSession();
				const { targetInfos } = await watcher.send("Target.getTargets");
				await watcher.detach();
				expect(targetInfos.map(info => info.targetId)).not.toContain(targetId);
			} finally {
				await releaseTab(name, { kill: true });
			}
		},
		45_000,
	);
});
