import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";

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
import { waitForDetached } from "@oh-my-pi/pi-coding-agent/tools/browser/selector-wait";
import type { ReadyInfo, WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	acquireTab,
	freezeTabsForOwner,
	getTab,
	initializeTabWorkerForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ServerWebSocket } from "bun";
import type { CDPSession } from "puppeteer-core";
import { chromiumAvailable, visibleBrowserAvailable } from "./chromium-probe";

setDefaultTimeout(45_000);

const CHROMIUM_AVAILABLE = await chromiumAvailable();
// Headful launches additionally need a display, and must never open a desktop window during ordinary runs:
// the manual viewport smoke test runs only with OMP_TEST_VISIBLE_BROWSER=1.
const VISIBLE_BROWSER_AVAILABLE = process.env.OMP_TEST_VISIBLE_BROWSER === "1" && (await visibleBrowserAvailable());

// One headless Chromium for the file: every test opens and closes its own tabs, and none changes the browser in a
// way another test reads.
let sharedHeadless: PuppeteerBrowserHandle | undefined;

beforeAll(async () => {
	if (!CHROMIUM_AVAILABLE) return;
	const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in launched)) throw new Error("Expected a Puppeteer browser");
	holdBrowser(launched);
	sharedHeadless = launched;
});

afterAll(async () => {
	if (sharedHeadless) await releaseBrowser(sharedHeadless, { kill: true });
});

function headless(): PuppeteerBrowserHandle {
	if (!sharedHeadless?.browser.connected) throw new Error("Expected the shared headless browser");
	return sharedHeadless;
}

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

const html = (body: string): string => `data:text/html,${encodeURIComponent(body)}`;

/** Open a headless tab (default page: titled with the tab's name), run `body`, then kill the tab. */
async function withTab(
	options: { url?: string; ownerSessionId?: string; browser?: PuppeteerBrowserHandle },
	body: (name: string, url: string) => Promise<void>,
): Promise<void> {
	const name = `tab-${crypto.randomUUID()}`;
	const url = options.url ?? `data:text/html,<title>${name}</title>`;
	try {
		await acquireTab(name, options.browser ?? headless(), {
			url,
			ownerSessionId: options.ownerSessionId,
			timeoutMs: 30_000,
		});
		await body(name, url);
	} finally {
		await releaseTab(name, { kill: true });
	}
}

/** Run `body` on a headless Chromium of its own, then kill it: the shared one stays up whatever happens to this one. */
async function withOwnBrowser(body: (browser: PuppeteerBrowserHandle) => Promise<void>): Promise<void> {
	// `insecure` keys the launch apart from the shared browser's, so the registry starts a second Chromium.
	const launched = await acquireBrowser({ kind: "headless", headless: true, insecure: true }, { cwd: process.cwd() });
	if (!("browser" in launched)) throw new Error("Expected a Puppeteer browser");
	holdBrowser(launched);
	try {
		await body(launched);
	} finally {
		await releaseBrowser(launched, { kill: true });
	}
}

async function run(name: string, code: string, timeoutMs = 10_000): Promise<unknown> {
	return (await runInTab(name, { code, timeoutMs, session })).returnValue;
}

/** The run's rejection as text. */
async function failure(name: string, code: string): Promise<string> {
	return String(await runInTab(name, { code, timeoutMs: 10_000, session }).catch((error: unknown) => error));
}

function workerTab(name: string) {
	const tab = getTab(name);
	if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
	return tab;
}

/** Make `worker.terminate()` run `after` once the real terminate finished. */
function afterTerminate(worker: { terminate(): Promise<void> }, after: () => Promise<void>) {
	const terminate = worker.terminate.bind(worker);
	return spyOn(worker, "terminate").mockImplementation(async () => {
		await terminate();
		await after();
	});
}

async function liveTargetIds(): Promise<string[]> {
	const watcher = await headless().browser.target().createCDPSession();
	const { targetInfos } = await watcher.send("Target.getTargets");
	await watcher.detach();
	return targetInfos.map(info => info.targetId);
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

	emit(msg: WorkerOutbound): void {
		for (const handler of this.#messageHandlers) handler(msg);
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

	// The inline transport delivers messages on microtasks, so what follows `setup` can land in the same tick; the
	// single listener spanning both phases must handle it instead of dropping it or reporting the generic timeout.
	it("resolves with ready info when the worker sends setup before ready", async () => {
		const worker = new FakeStartupWorker();
		const info: ReadyInfo = {
			url: "about:blank",
			title: "Test",
			viewport: { width: 1280, height: 720 },
			targetId: "t",
		};
		const pending = initializeTabWorkerForTest(worker, initPayload, 1_000);
		worker.emit({ type: "setup" });
		worker.emit({ type: "ready", info });
		await expect(pending).resolves.toEqual(info);
	});

	it("surfaces a reported init failure that arrives right after setup", async () => {
		const worker = new FakeStartupWorker();
		const pending = initializeTabWorkerForTest(worker, initPayload, 3_000);
		worker.emit({ type: "setup" });
		const error = { name: "Error", message: "connect failed", isToolError: false, isAbort: false };
		worker.emit({ type: "init-failed", error });
		await expect(pending).rejects.toThrow("connect failed");
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("OMP-owned browser evaluation", () => {
	it("continues detached polling after a real document context replacement", async () => {
		const page = await headless().browser.newPage();
		const queried = Promise.withResolvers<void>();
		const replaced = Promise.withResolvers<void>();
		let first = true;
		try {
			await page.setContent('<button id="present">old document</button>');
			const frame = page.mainFrame();
			const pending = waitForDetached(async () => {
				if (!first) return frame.$("#present");
				first = false;
				const stale = await frame.$("#present");
				if (!stale) throw new Error("Expected an old-document handle");
				queried.resolve();
				await replaced.promise;
				try {
					return (await stale.evaluateHandle(element => element)).asElement();
				} finally {
					await stale.dispose().catch(() => undefined);
				}
			}, new AbortController().signal).then(
				value => ({ value }),
				error => ({ error }),
			);
			await queried.promise;
			await page.goto("data:text/html,new-document");
			replaced.resolve();
			expect(await pending).toEqual({ value: null });
		} finally {
			replaced.resolve();
			await page.close().catch(() => undefined);
		}
	});

	it("accepts selector wait states on tabs and frames, rejects unknown options, and settles across navigation", async () => {
		const fixture =
			'<button id="visible">shown</button><div id="hidden" style="display:none">hidden</div><iframe name="child" srcdoc="<div id=hidden style=display:none>hidden</div><div id=visible>shown</div>"></iframe>';
		await withTab({ url: html(fixture) }, async name => {
			const code = `
				const timesOut = wait => wait.then(() => false, e => e.message.includes("timed out"));
				const refOf = async target => (await target.ariaSnapshot("#visible")).match(/ref=(e[0-9]+)/)[1];
				const style = (target, js) => target.evaluate("document.querySelector('#visible')" + js);
				const handles = [];
				const kept = async wait => { const handle = await wait; handles.push(handle); return !!handle; };
				const rejected = await Promise.all([{state:"gone"}, {visble:true}, {visible:"true"}, {hidden:1}, {timeout:"250"},
					{visible:true, hidden:true}].map(opts => tab.waitForSelector("#visible", opts).then(() => "accepted", e => e.message)));
				const frame = await tab.frame("child");
				// A frame wait whose catch is attached only after the real Chromium timeout fired still settles in the run.
				const delayedCatch = frame.waitForSelector("#missing", {timeout:50});
				await wait(150);
				const nulls = [
					await tab.waitForSelector("#removed", {state:"hidden"}),
					await tab.waitForSelector("#removed", {state:"detached"}),
					await tab.waitForSelector("#removed", {hidden:true}),
				];
				const truthy = [
					await kept(tab.waitForSelector("#hidden", {state:"hidden"})),
					await kept(tab.waitForSelector("#hidden", {state:"attached"})),
					await kept(tab.waitForSelector("#visible", {state:"visible", timeout:Infinity})),
					await kept(tab.waitForSelector("#visible", {visible:true})),
					await frame.waitForSelector("#removed", {state:"hidden"}),
					await frame.waitForSelector("#removed", {state:"detached"}),
					await frame.waitForSelector("#hidden", {state:"attached", timeout:Infinity}),
					await timesOut(tab.waitForSelector("#hidden", {state:"detached", timeout:50})),
				];
				const frameRef = await refOf(frame);
				truthy.push(
					await timesOut(frame.waitForSelector(frameRef, {state:"detached", timeout:50})),
					await frame.waitForSelector(frameRef, {state:"visible"}),
				);
				await style(frame, ".style.display = 'none'");
				truthy.push(
					await frame.waitForSelector(frameRef, {state:"hidden"}),
					await timesOut(frame.waitForSelector(frameRef, {state:"visible", timeout:50})),
				);
				await style(frame, ".remove()");
				truthy.push(
					await frame.waitForSelector(frameRef, {state:"detached"}),
					await frame.waitForSelector(frameRef, {state:"hidden"}),
				);
				const ref = await refOf(tab);
				truthy.push(
					await timesOut(tab.waitForSelector(ref, {state:"detached", timeout:50})),
					await timesOut(tab.waitForSelector(ref, {state:"hidden", timeout:50})),
				);
				await style(tab, ".style.display = 'none'");
				truthy.push(
					await timesOut(tab.waitForSelector(ref, {state:"visible", timeout:50})),
					await kept(tab.waitForSelector(ref, {state:"hidden"})),
					await kept(tab.waitForSelector(ref, {hidden:true})),
				);
				const pendingVisible = tab.waitForSelector(ref, {state:"visible"});
				await style(tab, ".style.display = ''");
				truthy.push(await kept(pendingVisible));
				await Promise.all(handles.map(handle => handle.dispose()));
				await style(tab, ".remove()");
				nulls.push(await tab.waitForSelector(ref, {state:"detached"}), await tab.waitForSelector(ref, {state:"hidden"}));
				truthy.push(await timesOut(delayedCatch));
				// A public detached wait completes when navigation replaces the document.
				const navigatedAway = tab.waitForSelector("#hidden", {state:"detached", timeout:2000});
				await tab.evaluate("document.querySelector('#hidden').isConnected");
				await page.goto("data:text/html,replacement-document");
				nulls.push(await navigatedAway);
				return { rejected, nulls, truthy };`;
			expect(await run(name, code)).toEqual({
				rejected: Array(6).fill(expect.stringContaining("waitForSelector() accepts")),
				nulls: Array(6).fill(null),
				truthy: Array(21).fill(true),
			});
		});
	});

	it("adopts isolated element arguments into the main world without consuming caller handles", async () => {
		await withTab(
			{ url: html('<button id="first">First</button><button id="second">Second</button>') },
			async name => {
				const code = `
				await tab.evaluate("globalThis.__ompPageMarker = 'main-world'");
				const first = await tab.waitForSelector("#first");
				const second = await tab.waitForSelector("#second");
				const mainElement = await page.evaluateHandle(() => {
					//!world=main
					return document.querySelector("#first");
				});
				const mainObject = await page.evaluateHandle(() => {
					//!world=main
					return { value: 9 };
				});
				const evaluated = await tab.evaluate(
					(a, b, existingElement, existingObject, plain) => ({
						marker: globalThis.__ompPageMarker,
						texts: [a.textContent, b.textContent, existingElement.textContent],
						mainValue: existingObject.value,
						plain,
					}),
					first, second, mainElement, mainObject, { asElement: "ordinary-data", nested: { value: 4 } },
				);
				const callbackFailure = await tab.evaluate(() => { throw new Error("expected callback failure"); }, first, second)
					.then(() => "", error => error.message);
				const stringMarker = await tab.evaluate("globalThis.__ompPageMarker", first, second);
				const handlesAfterward = [
					await first.evaluate(element => element.textContent),
					await second.evaluate(element => element.textContent),
					await mainElement.evaluate(element => element.textContent),
					await mainObject.evaluate(object => object.value),
				];
				await Promise.all([first.dispose(), second.dispose(), mainElement.dispose(), mainObject.dispose()]);
				return { evaluated, callbackFailure, stringMarker, handlesAfterward };`;
				expect(await run(name, code, 15_000)).toEqual({
					evaluated: {
						marker: "main-world",
						texts: ["First", "Second", "First"],
						mainValue: 9,
						plain: { asElement: "ordinary-data", nested: { value: 4 } },
					},
					callbackFailure: expect.stringContaining("expected callback failure"),
					stringMarker: "main-world",
					handlesAfterward: ["First", "Second", "First", 9],
				});
			},
		);
	});

	const pageContractFixture = `<script>
		globalThis.__ompPageMarker = 47;
		customElements.define("x-answer", class extends HTMLElement { get answer() { return 42; } });
	</script><x-answer id="first"></x-answer><x-answer></x-answer>`;

	it.each<[string, string, unknown]>([
		[
			"runs page evaluation methods and chained calls in the main world, and reports a missing $eval selector",
			`const first = await page.$("#first");
			const marker = await page.evaluateHandle(() => globalThis.__ompPageMarker);
			try {
				return [
					await page.evaluate(() => globalThis.__ompPageMarker),
					await page.evaluate("globalThis.__ompPageMarker"),
					await marker.jsonValue(),
					await page.evaluate(element => element.answer, first),
					await page.$eval("#first", (element, add) => element.answer + add, 1),
					await page.$$eval("x-answer", elements => elements.map(element => element.answer)),
					await page.on("console", () => {}).evaluate(() => globalThis.__ompPageMarker),
					await page.evaluate(() => String(customElements)),
					await page.$eval("#absent", element => element.answer).catch(error => error.message),
				];
			} finally { await Promise.all([first.dispose(), marker.dispose()]); }`,
			[
				47,
				47,
				47,
				42,
				43,
				[42, 42],
				47,
				"[object CustomElementRegistry]",
				expect.stringContaining('failed to find element matching selector "#absent"'),
			],
		],
		[
			"bounds false and never-settling predicates by the wait deadline",
			`return Promise.all([() => false, () => Promise.withResolvers().promise].map(predicate =>
				page.waitForFunction(predicate, { timeout: 200 }).then(() => "resolved", error => error.name)));`,
			["TimeoutError", "TimeoutError"],
		],
		[
			"observes a transient DOM mutation without leaking query bindings",
			`const pending = page.waitForFunction(() => {
				globalThis.__ompChecks = (globalThis.__ompChecks ?? 0) + 1;
				return document.querySelector("#flash")?.id;
			}, { polling: "mutation" });
			await page.waitForFunction(() => globalThis.__ompChecks >= 1);
			await page.evaluate(() => {
				const flash = document.createElement("i");
				flash.id = "flash";
				document.body.append(flash);
				Promise.resolve().then(() => Promise.resolve()).then(() => flash.remove());
			});
			const handle = await pending;
			try {
				return [await handle.jsonValue(),
					await page.evaluate(() => Object.keys(globalThis).filter(key => /puppeteer|QuerySelector/.test(key)))];
			} finally { await handle.dispose(); }`,
			["flash", []],
		],
		[
			"runs numeric polling on the page interval",
			`const clock = await page.createCDPSession();
			await clock.send("Emulation.setVirtualTimePolicy", { policy: "pause" });
			const count = () => page.evaluate(() => globalThis.__ompNumericChecks);
			const pending = page.waitForFunction(() => {
				globalThis.__ompNumericChecks = (globalThis.__ompNumericChecks ?? 0) + 1;
				return globalThis.__ompNumericChecks === 3;
			}, { polling: 17, timeout: 0 });
			try {
				await (await page.waitForFunction(() => globalThis.__ompNumericChecks >= 1, { polling: "mutation" })).dispose();
				const checks = [await count()];
				for (const budget of [16, 1, 17]) {
					const elapsed = Promise.withResolvers();
					clock.once("Emulation.virtualTimeBudgetExpired", elapsed.resolve);
					await clock.send("Emulation.setVirtualTimePolicy", { policy: "advance", budget });
					await elapsed.promise;
					checks.push(await count());
				}
				await (await pending).dispose();
				return checks;
			} finally { await clock.detach(); }`,
			[1, 1, 2, 3],
		],
		[
			"rejects unsupported polling values before evaluating the predicate",
			`return Promise.all(["rafx", true].map(polling =>
				page.waitForFunction(() => { throw new Error("predicate ran"); }, { polling, timeout: 0 })
					.then(() => "resolved", error => error.message)));`,
			["Unknown polling option: rafx", "Unknown polling option: true"],
		],
		[
			"preserves abort reasons and stops the page poller",
			`const reason = new Error("caller stopped waiting");
			const preAborted = new AbortController();
			preAborted.abort(reason);
			const outcomes = [await page.waitForFunction(() => false, { signal: preAborted.signal }).then(() => false, error => error === reason)];
			const frame = () => page.evaluate(() => new Promise(requestAnimationFrame));
			for (const polling of ["raf", "mutation"]) {
				await page.evaluate(() => { globalThis.__ompAbortChecks = 0; });
				const controller = new AbortController();
				const pending = page.waitForFunction(() => {
					globalThis.__ompAbortChecks++;
					return false;
				}, { polling, timeout: 0, signal: controller.signal }).then(() => false, error => error === reason);
				await page.waitForFunction(() => globalThis.__ompAbortChecks > 0);
				controller.abort(reason);
				outcomes.push(await pending);
				await frame();
				const before = await page.evaluate(() => globalThis.__ompAbortChecks);
				await page.evaluate(() => { document.body.append(document.createElement("b")); });
				await frame();
				outcomes.push(before === await page.evaluate(() => globalThis.__ompAbortChecks));
			}
			return outcomes;`,
			Array(5).fill(true),
		],
		[
			"disposes the specific result returned after host cancellation",
			`const realm = page.mainFrame().mainRealm();
			const originalEvaluateHandle = realm.evaluateHandle;
			const sample = await page.evaluateHandle(() => ({}));
			const prototype = Object.getPrototypeOf(sample);
			const originalDispose = prototype.dispose;
			const controller = new AbortController();
			const release = Promise.withResolvers();
			const disposed = Promise.withResolvers();
			let lateHandle;
			prototype.dispose = function() {
				if (this === lateHandle) disposed.resolve();
				return originalDispose.call(this);
			};
			realm.evaluateHandle = async function(fn, ...args) {
				const handle = await originalEvaluateHandle.call(this, fn, ...args);
				if (String(fn).includes("held.promise")) {
					lateHandle = handle;
					controller.abort();
					await release.promise;
				}
				return handle;
			};
			try {
				const outcome = await page.waitForFunction(() => ({ late: true }), { signal: controller.signal })
					.then(() => "resolved", error => error.name);
				release.resolve();
				await disposed.promise;
				return outcome;
			} finally {
				release.resolve();
				realm.evaluateHandle = originalEvaluateHandle;
				prototype.dispose = originalDispose;
				await sample.dispose();
			}`,
			"AbortError",
		],
		[
			"cancels a wait whose poller cleanup never settles",
			`const sample = await page.evaluateHandle(() => ({}));
			const prototype = Object.getPrototypeOf(sample);
			const originalDispose = prototype.dispose;
			const controller = new AbortController();
			prototype.dispose = function() {
				queueMicrotask(() => controller.abort());
				return originalDispose.call(this).then(() => Promise.withResolvers().promise);
			};
			try {
				return await page.waitForFunction(() => true, { timeout: 0, signal: controller.signal })
					.then(() => "resolved", error => error.name);
			} finally {
				prototype.dispose = originalDispose;
				await sample.dispose();
			}`,
			"AbortError",
		],
		[
			"bounds the truthiness protocol call by timeout and cancellation",
			`const outcomes = [];
			for (const cancellation of ["timeout", "signal"]) {
				const realm = page.mainFrame().mainRealm();
				const originalEvaluate = realm.evaluate;
				const controller = new AbortController();
				realm.evaluate = function(fn, ...args) {
					if (!String(fn).includes("!!held")) return originalEvaluate.call(this, fn, ...args);
					if (cancellation === "signal") controller.abort();
					return originalEvaluate.call(this, held => {
						const { promise, resolve } = Promise.withResolvers();
						globalThis.__ompTruthinessRelease = () => resolve(!!held);
						return promise;
					}, ...args);
				};
				try {
					outcomes.push(await page.waitForFunction(() => true, {
						timeout: cancellation === "timeout" ? 50 : 0, signal: controller.signal,
					}).then(async handle => { await handle.dispose(); return "resolved"; }, error => error.name));
				} finally {
					realm.evaluate = originalEvaluate;
					await originalEvaluate.call(realm, () => globalThis.__ompTruthinessRelease?.());
				}
			}
			return outcomes;`,
			["TimeoutError", "AbortError"],
		],
		[
			"accepts concise predicates despite page Promise and Boolean shims",
			`await page.evaluate(() => {
				globalThis.__ompOriginalPromise = Promise;
				globalThis.__ompOriginalBoolean = Boolean;
				class LegacyPromise extends Promise {}
				Object.defineProperty(LegacyPromise, "withResolvers", { value: undefined });
				globalThis.Promise = LegacyPromise;
				globalThis.Boolean = () => false;
			});
			const values = [];
			try {
				for (const polling of [100, "raf", "mutation"]) {
					const method = polling === "raf"
						? { ready() { return globalThis.__ompPageMarker; } }.ready
						: new class { async ready() { return globalThis.__ompPageMarker; } }().ready;
					const handle = await page.waitForFunction(method, { polling });
					values.push(await handle.jsonValue());
					await handle.dispose();
				}
				return values;
			} finally {
				await page.evaluate(() => {
					globalThis.Promise = globalThis.__ompOriginalPromise;
					globalThis.Boolean = globalThis.__ompOriginalBoolean;
				});
			}`,
			[47, 47, 47],
		],
		[
			"reports predicate rejection without a page unhandled rejection",
			`await page.evaluate(() => {
				globalThis.__ompUnhandledWaits = 0;
				addEventListener("unhandledrejection", event => {
					if (String(event.reason).includes("expected poller rejection")) globalThis.__ompUnhandledWaits++;
				});
			});
			const outcomes = [];
			for (const polling of ["raf", "mutation"]) {
				outcomes.push(await page.waitForFunction(() => { throw new Error("expected poller rejection"); }, { polling })
					.then(() => "resolved", error => error.message));
			}
			return [...outcomes, await page.evaluate(() => globalThis.__ompUnhandledWaits)];`,
			["expected poller rejection", "expected poller rejection", 0],
		],
		[
			"retries a navigation context error without waiting for the polling interval",
			`const handle = await page.waitForFunction(() => {
				if (globalThis.__ompRetriedContext) return "retried";
				globalThis.__ompRetriedContext = true;
				throw new Error("Execution context was destroyed, most likely because of a navigation.");
			}, { polling: 5_000, timeout: 2_000 });
			try { return await handle.jsonValue(); } finally { await handle.dispose(); }`,
			"retried",
		],
	])("%s", async (_title, code, expected) => {
		await withTab({ url: html(pageContractFixture) }, async name => {
			expect(await run(name, code, 15_000)).toEqual(expected);
		});
	});

	it("tells a caller running calls on one tab together to await each one or use one run", async () => {
		await withTab({}, async name => {
			const [first, second] = await Promise.allSettled([
				run(name, "return await page.title();"),
				run(name, "return await page.title();"),
			]);
			expect(first?.status).toBe("fulfilled");
			const refused = String(second?.status === "rejected" ? second.reason : "");
			for (const part of ["is busy", "Await each call before starting the next", "tab.run("]) {
				expect(refused).toContain(part);
			}
		});
	});

	it("says where run code runs when it reaches for a page global, and not when the page throws", async () => {
		// The page deletes its own `CSS`, so reading it in the page fails with the same name.
		await withTab({ url: html("<script>delete window.CSS</script>") }, async name => {
			const stack = (code: string): Promise<string> =>
				runInTab(name, { code, timeoutMs: 10_000, session }).then(
					() => `${code} succeeded`,
					(error: unknown) => (error instanceof Error ? `${error.stack}` : String(error)),
				);
			const reached = await stack("return document.title;");
			expect(reached).toStartWith("ReferenceError: document is not defined: ");
			expect(reached).toContain("tab.evaluate(");
			expect(await stack("return await tab.evaluate(() => CSS.escape('a'));")).toStartWith(
				"ReferenceError: CSS is not defined\n",
			);
			expect(await stack("return cellVariable;")).toStartWith("ReferenceError: cellVariable is not defined\n");
		});
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("OMP-owned browser input", () => {
	it("clicks background tabs through selector, observed handle, and raw Puppeteer actions", async () => {
		const fixture = `<button onclick="document.querySelector('output').textContent++">Increment</button><output>0</output>`;
		await withTab({ url: html(fixture) }, async name => {
			const foreground = await headless().browser.newPage();
			try {
				await foreground.bringToFront();
				const code = `await tab.click("button");
					const observation = await tab.observe();
					await (await tab.id(observation.elements[0].id)).click();
					await page.click("button");
					return await page.$eval("output", element => element.textContent);`;
				expect(await run(name, code, 15_000)).toBe("3");
			} finally {
				await foreground.close();
			}
		});
	});

	it("waits for a hover target's layout box, then hovers it as Puppeteer does", async () => {
		const mark = `onmouseover="this.dataset.hovered = 'yes'"`;
		// Responsive markup: the first `.menu` is the hidden desktop copy. A row's actions show only on hover.
		const fixture = `<style>.del { opacity: 0 } .row:hover .del { opacity: 1 }
			.edit { visibility: hidden } #edit-row:hover .edit { visibility: visible }
			@keyframes drift { from { transform: translateX(0) } to { transform: translateX(200px) } }</style>
			<a class="menu" href="#" style="display:none">Menu</a>
			<a class="menu" id="mobile" href="#" ${mark}>Menu</a>
			<div class="row">Row <button class="del" ${mark}>Delete</button></div>
			<div id="edit-row">Row <button class="edit">Edit</button></div>
			<span id="icon-host" ${mark}><svg id="icon" width="20" height="20" style="pointer-events:none"><rect width="20" height="20"/></svg></span>
			<div><button id="drifting" style="animation: drift 1s linear infinite" ${mark}>Drifting</button></div>
			<div style="margin-top:1500px"><button id="low" ${mark}>Low</button></div>
			<div style="margin-top:2000px"><button id="far" ${mark}>Far</button></div>
			<nav id="drawer" style="position:fixed;left:-300px;top:0;width:200px;height:100px">Drawer</nav>`;
		await withTab({ url: html(fixture) }, async name => {
			const attempt = (code: string, timeoutMs?: number): Promise<unknown> =>
				run(
					name,
					`try { ${code} } catch (error) { return error instanceof Error ? error.message : String(error); }`,
					timeoutMs,
				);
			const hovered = (selector: string, probe: string): Promise<unknown> =>
				attempt(`await tab.hover("${selector}"); return ${probe};`);

			// These independent targets cannot be hovered, so wait for their diagnostics concurrently.
			const [viaSelector, viaHandle, offCanvas] = (await run(
				name,
				`const message = action => action().then(() => "hovered", error => error instanceof Error ? error.message : String(error));
				return await Promise.all([
					message(() => tab.hover(".menu")),
					message(async () => (await tab.waitForSelector(".menu")).hover()),
					message(() => tab.hover("#drawer")),
				]);`,
				3_000,
			)) as string[];
			expect(viaSelector).toContain(
				"never became clickable (last check: display:none; selector matches 2 element(s))",
			);
			expect(viaHandle).toContain("handle.hover() timed out");
			expect(viaHandle).toContain("never became clickable (last check: display:none)");
			expect(offCanvas).toContain(
				"never became clickable (last check: off-viewport; selector matches 1 element(s))",
			);
			// What hovering may reveal is hovered at once; a target that keeps moving is not held back until it stops.
			expect([
				await hovered("#mobile", `await tab.attr("#mobile", "data-hovered")`),
				await hovered(".del", `await tab.attr(".del", "data-hovered")`),
				await hovered(".edit", `await tab.isVisible(".edit")`),
				await hovered("#icon", `await tab.attr("#icon-host", "data-hovered")`),
				await hovered("#drifting", `"hovered"`),
			]).toEqual(["yes", "yes", true, "yes", "hovered"]);
			// Puppeteer scrolls only a target that is not fully in view, through a handle too.
			expect(
				await attempt(`const before = await tab.evaluate(() => {
					const low = document.querySelector("#low");
					window.scrollTo(0, low.offsetTop + low.offsetHeight + 8 - innerHeight);
					return scrollY;
				});
				await tab.hover("#low");
				return (await tab.evaluate(() => scrollY)) === before && before > 0;`),
			).toBe(true);
			expect(
				await attempt(`await tab.evaluate(() => window.scrollTo(0, 0));
				await (await tab.waitForSelector("#far")).hover();
				return [await tab.attr("#far", "data-hovered"), await tab.evaluate(() => scrollY > 0)];`),
			).toEqual(["yes", true]);
		});
	});
});

describe("visible OMP-owned browser tabs", () => {
	it.skipIf(!VISIBLE_BROWSER_AVAILABLE)(
		"creates independent pages without pinning the resizable window viewport",
		async () => {
			let browser: BrowserHandle | undefined;
			const names: string[] = [];
			const open = async (label: string) => {
				if (!browser) throw new Error("Expected a browser");
				const name = `visible-owned-${label}-${crypto.randomUUID()}`;
				const url = `data:text/html,<title>${name}</title>`;
				names.push(name);
				return { url, opened: await acquireTab(name, browser, { url, timeoutMs: 30_000 }) };
			};
			try {
				browser = await acquireBrowser({ kind: "headless", headless: false }, { cwd: process.cwd() });
				if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
				const first = await open("a");
				// Shared broker launches use --no-startup-window. Mirror that OMP-owned-only target set, but only after
				// the owned page exists: a headful Chromium quits when its last window closes.
				for (const page of await browser.browser.pages()) {
					if (page.url() !== first.url) await page.close();
				}
				const remaining = await browser.browser.pages();
				expect(remaining.map(page => page.url())).toEqual([first.url]);
				const firstPage = remaining[0];
				if (!firstPage) throw new Error("Expected the first managed page");

				const viewport = () => firstPage.evaluate(() => ({ width: innerWidth, height: innerHeight }));
				const before = await viewport();
				const client = await firstPage.createCDPSession();
				const { windowId } = await client.send("Browser.getWindowForTarget");
				await client.send("Browser.setWindowBounds", { windowId, bounds: { width: 1700, height: 1000 } });
				const after = await viewport();
				expect(after.width).toBeGreaterThan(before.width + 100);
				expect(after.height).toBeGreaterThan(before.height + 100);

				const second = await open("b");
				expect(second.opened.tab.targetId).not.toBe(first.opened.tab.targetId);
				expect(firstPage.url()).toBe(first.url);
			} finally {
				for (const name of names.reverse()) await releaseTab(name, { kill: true });
				if (browser && "browser" in browser && browser.browser.connected) {
					await releaseBrowser(browser, { kill: true });
				}
			}
		},
	);

	it.skipIf(!CHROMIUM_AVAILABLE)("keeps deterministic viewport emulation for hidden launches", async () => {
		await withTab({}, async (_name, url) => {
			const page = (await headless().browser.pages()).find(candidate => candidate.url() === url);
			if (!page) throw new Error("Expected the managed hidden page");
			expect(await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }))).toEqual(
				{ width: 1365, height: 768, dpr: 1.25 },
			);
		});
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser tabs whose renderer crashed", () => {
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
	async function crashRenderer(url: string, browser = headless()): Promise<void> {
		const { client, crashed } = await watchRenderer(browser, url);
		// Page.crash never answers: the renderer it would answer from is gone.
		void client.send("Page.crash").catch(() => undefined);
		await crashed;
	}

	const RELOADED = "its page reloaded";
	const TITLE = "return await page.title();";

	/** The id, method and session a CDP frame names; empty for a frame that is not a JSON object. */
	function frameHeader(frame: string | ArrayBuffer | Buffer): { id?: number; method?: string; sessionId?: string } {
		if (frame instanceof ArrayBuffer) return {};
		let parsed: unknown;
		try {
			parsed = JSON.parse(String(frame));
		} catch {
			return {};
		}
		if (!isRecord(parsed)) return {};
		return {
			id: typeof parsed.id === "number" ? parsed.id : undefined,
			method: typeof parsed.method === "string" ? parsed.method : undefined,
			sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined,
		};
	}

	/** A WebSocket relay between the tab workers of one browser and Chromium; see {@link relayWorkers}. */
	interface WorkerRelay {
		holdCrashReport(): void;
		holdCloseReport(opts?: { untilRelease?: boolean }): void;
		holdNavigation(): void;
		dropNextAnswer(): void;
		closeAfterAnswer(text: string): void;
		dropConnection(): void;
		atPageCommand(method: string, action: "close" | "hold", opts?: { nth?: number; after?: string }): void;
		toWorker(match: (frame: string) => boolean): Promise<void>;
		readonly crashReportHeld: Promise<void>;
		readonly closeReportHeld: Promise<void>;
		readonly navigationHeld: Promise<void>;
		readonly droppedCommandSent: Promise<void>;
		readonly closed: Promise<void>;
		readonly pageCommandReached: Promise<void>;
		readonly pageCommandSeen: boolean;
		readonly releasedBy: string | undefined;
		release(): void;
		close(): void;
	}

	/**
	 * Route the tab workers `browser` starts through a WebSocket relay in this thread, so a test can give the first of
	 * them the message order a busy host can give it; the workers after it pass straight through. One mode at a time:
	 * - `holdCrashReport()`: from Chromium's next `Inspector.targetCrashed` on, what Chromium sends the worker waits,
	 *   in order, until the worker sends a command (`releasedBy` names it); `crashReportHeld` resolves once it waits.
	 * - `holdCloseReport()`: the same from Chromium's next report that the page's session or target ended
	 *   (`Target.detachedFromTarget`, `Target.targetDestroyed`, `Inspector.detached`); `closeReportHeld` resolves then.
	 *   With `untilRelease`, a command from the worker does not end the wait: only `release()` does.
	 * - `holdNavigation()`: the worker's next `Page.navigate` and what it sends after it wait, and so does what Chromium
	 *   sends it from its next `Inspector.targetCrashed` on; `release()` sends the held commands to Chromium, then the
	 *   held frames to the worker. `navigationHeld` and `crashReportHeld` resolve as each starts waiting.
	 * - `dropNextAnswer()`: Chromium's answer to the worker's next page-session command never reaches the worker;
	 *   `droppedCommandSent` resolves once that command went to Chromium.
	 * - `closeAfterAnswer(text)`: Chromium's answer to the worker's next command whose frame holds `text` reaches the
	 *   worker, and then the relay ends the worker's connection, as a dropped socket would; Chromium and the page stay
	 *   up. `closed` resolves then.
	 * `dropConnection()` ends the first worker's connection now, as a dropped socket would; Chromium and the page stay up.
	 * `atPageCommand(method, action, { nth, after })` acts at that worker's `nth` (default 1) page-session command
	 * `method`, counted from its next command `after` when given: `"close"` ends the worker's connection instead of
	 * sending the command, as a dropped socket would (Chromium and the page stay up); `"hold"` sends it, and what Chromium
	 * sends the worker from then on waits until `release()`. `pageCommandReached` resolves then. Use it with no mode set.
	 * `toWorker(match)` resolves once a frame from Chromium that `match` accepts went to that worker.
	 */
	function relayWorkers(browser: PuppeteerBrowserHandle): WorkerRelay {
		interface Link {
			first: boolean;
			chromium: WebSocket;
			outbox: (string | Buffer)[];
		}
		const endpoint = browser.wsEndpoint;
		let links = 0;
		let mode: "pass" | "report" | "navigation" | "drop-answer" | "close-after-answer" = "pass";
		let heldReports: readonly string[] = [];
		let releaseOnCommand = true;
		let closeMarker: string | undefined;
		let toWorkerHeld: (string | ArrayBuffer)[] | undefined;
		let toChromiumHeld: (string | Buffer)[] | undefined;
		let awaitedId: number | undefined;
		let releasedBy: string | undefined;
		let first: { link: Link; worker: ServerWebSocket<Link> } | undefined;
		const crashReportHeld = Promise.withResolvers<void>();
		const closeReportHeld = Promise.withResolvers<void>();
		let onReportHeld = (): void => {};
		const navigationHeld = Promise.withResolvers<void>();
		const droppedCommandSent = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		let pageCommand: { method: string; action: "close" | "hold"; left: number; after?: string } | undefined;
		let pageCommandSeen = false;
		const pageCommandReached = Promise.withResolvers<void>();
		const watchers: { match: (frame: string) => boolean; seen: () => void }[] = [];
		const sendToChromium = (link: Link, frame: string | Buffer): void => {
			if (link.chromium.readyState === WebSocket.OPEN) link.chromium.send(frame);
			else link.outbox.push(frame);
		};
		const sendToWorker = (worker: ServerWebSocket<Link>, data: string | ArrayBuffer): void => {
			worker.send(data);
			if (typeof data !== "string") return;
			for (const watcher of watchers) if (watcher.match(data)) watcher.seen();
		};
		const server = Bun.serve<Link>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, server) {
				const link: Link = { first: ++links === 1, chromium: new WebSocket(endpoint), outbox: [] };
				link.chromium.binaryType = "arraybuffer";
				if (server.upgrade(req, { data: link })) return undefined;
				link.chromium.close();
				return new Response("Expected a WebSocket upgrade", { status: 400 });
			},
			websocket: {
				open(worker) {
					const link = worker.data;
					if (link.first) first = { link, worker };
					link.chromium.onopen = () => {
						for (const frame of link.outbox.splice(0)) link.chromium.send(frame);
					};
					link.chromium.onmessage = event => {
						const data: string | ArrayBuffer = event.data;
						if (!link.first) {
							worker.send(data);
							return;
						}
						if (toWorkerHeld) {
							toWorkerHeld.push(data);
							return;
						}
						const { id, method } = frameHeader(data);
						const holdsCrash = mode === "navigation" && toChromiumHeld !== undefined;
						if (
							method !== undefined &&
							((mode === "report" && heldReports.includes(method)) ||
								(holdsCrash && method === "Inspector.targetCrashed"))
						) {
							toWorkerHeld = [data];
							if (holdsCrash) crashReportHeld.resolve();
							else onReportHeld();
							return;
						}
						if (awaitedId !== undefined && id === awaitedId) {
							if (mode === "drop-answer") return;
							if (mode === "close-after-answer") {
								mode = "pass";
								sendToWorker(worker, data);
								worker.close();
								link.chromium.close();
								closed.resolve();
								return;
							}
						}
						sendToWorker(worker, data);
					};
					link.chromium.onclose = () => worker.close();
				},
				message(worker, frame) {
					const link = worker.data;
					if (!link.first) {
						sendToChromium(link, frame);
						return;
					}
					const { id, method, sessionId } = frameHeader(frame);
					if (pageCommand && method !== undefined) {
						if (pageCommand.after !== undefined) {
							if (method === pageCommand.after) pageCommand.after = undefined;
						} else if (method === pageCommand.method && sessionId && --pageCommand.left === 0) {
							const { action } = pageCommand;
							pageCommand = undefined;
							pageCommandSeen = true;
							pageCommandReached.resolve();
							if (action === "close") {
								worker.close();
								link.chromium.close();
								return;
							}
							toWorkerHeld = [];
						}
					}
					if (mode === "navigation") {
						if (toChromiumHeld) {
							toChromiumHeld.push(frame);
							return;
						}
						if (method === "Page.navigate") {
							toChromiumHeld = [frame];
							navigationHeld.resolve();
							return;
						}
					}
					sendToChromium(link, frame);
					if (awaitedId === undefined && mode === "drop-answer" && sessionId) {
						awaitedId = id;
						droppedCommandSent.resolve();
					}
					if (
						awaitedId === undefined &&
						mode === "close-after-answer" &&
						closeMarker &&
						String(frame).includes(closeMarker)
					)
						awaitedId = id;
					if (mode === "report" && toWorkerHeld && releaseOnCommand) {
						releasedBy = method;
						mode = "pass";
						const held = toWorkerHeld;
						toWorkerHeld = undefined;
						for (const data of held) sendToWorker(worker, data);
					}
				},
				close(worker) {
					worker.data.chromium.close();
				},
			},
		});
		browser.wsEndpoint = `ws://127.0.0.1:${server.port}${new URL(endpoint).pathname}`;
		return {
			holdCrashReport: (): void => {
				mode = "report";
				heldReports = ["Inspector.targetCrashed"];
				onReportHeld = crashReportHeld.resolve;
			},
			holdCloseReport: (opts?: { untilRelease?: boolean }): void => {
				mode = "report";
				heldReports = ["Target.detachedFromTarget", "Target.targetDestroyed", "Inspector.detached"];
				onReportHeld = closeReportHeld.resolve;
				releaseOnCommand = !opts?.untilRelease;
			},
			holdNavigation: (): void => {
				mode = "navigation";
			},
			dropNextAnswer: (): void => {
				mode = "drop-answer";
			},
			closeAfterAnswer: (text: string): void => {
				mode = "close-after-answer";
				closeMarker = text;
			},
			dropConnection: (): void => {
				if (!first) throw new Error("No tab worker connected through the relay");
				first.worker.close();
				first.link.chromium.close();
			},
			atPageCommand: (method: string, action: "close" | "hold", opts?: { nth?: number; after?: string }): void => {
				pageCommand = { method, action, left: opts?.nth ?? 1, after: opts?.after };
			},
			toWorker: (match: (frame: string) => boolean): Promise<void> => {
				const seen = Promise.withResolvers<void>();
				watchers.push({ match, seen: seen.resolve });
				return seen.promise;
			},
			crashReportHeld: crashReportHeld.promise,
			closeReportHeld: closeReportHeld.promise,
			navigationHeld: navigationHeld.promise,
			droppedCommandSent: droppedCommandSent.promise,
			closed: closed.promise,
			pageCommandReached: pageCommandReached.promise,
			get pageCommandSeen(): boolean {
				return pageCommandSeen;
			},
			get releasedBy(): string | undefined {
				return releasedBy;
			},
			release: (): void => {
				if (!first) throw new Error("No tab worker connected through the relay");
				mode = "pass";
				const commands = toChromiumHeld ?? [];
				const frames = toWorkerHeld ?? [];
				toChromiumHeld = undefined;
				toWorkerHeld = undefined;
				for (const frame of commands) sendToChromium(first.link, frame);
				for (const data of frames) sendToWorker(first.worker, data);
			},
			close: (): void => {
				browser.wsEndpoint = endpoint;
				server.stop(true);
			},
		};
	}

	/** Run `body` with the tab workers `browser` starts routed through {@link relayWorkers}. */
	async function withRelay(
		browser: PuppeteerBrowserHandle,
		body: (relay: WorkerRelay) => Promise<void>,
	): Promise<void> {
		const relay = relayWorkers(browser);
		try {
			await body(relay);
		} finally {
			relay.close();
		}
	}

	/**
	 * A tab whose document-start script adds then removes `element`: a run's navigation reaches Chromium after the
	 * renderer crashed, and the worker reads the crash report after that. Returns the run's rejection as text.
	 */
	async function crashUnderNavigationWithInitScript(element: "iframe" | "div"): Promise<string> {
		let failed = "";
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					const script = `(() => { const container = document.head ?? document.documentElement; if (!container) return; const added = document.createElement(${JSON.stringify(element)}); added.style.display = "none"; container.appendChild(added); void added.contentWindow; added.remove(); })();`;
					expect(await run(name, `await tab.addInitScript(${JSON.stringify(script)}); return 1;`)).toBe(1);
					relay.holdNavigation();
					const next = `data:text/html,<title>${name}-next</title>`;
					const call = failure(name, `await tab.goto(${JSON.stringify(next)});`);
					await relay.navigationHeld;
					await crashRenderer(url, browser);
					await relay.crashReportHeld;
					relay.release();
					failed = await call;
				});
			});
		});
		return failed;
	}

	it("fails a call on a tab whose renderer crashed while idle at once, with the page reloaded for the next and closed on release", async () => {
		await withTab({}, async (name, url) => {
			const { targetId } = workerTab(name);
			await crashRenderer(url);
			const idle = await failure(name, TITLE);
			expect(idle).toContain("Browser tab's renderer");
			expect(idle).toContain(RELOADED);
			expect(await run(name, TITLE)).toBe(name);
			// Releasing the reattached headless tab closes its page.
			await releaseTab(name, { kill: false });
			expect(await liveTargetIds()).not.toContain(targetId);
		});
	});

	it("fails the call in flight when the renderer crashes under it", async () => {
		await withTab({}, async (name, url) => {
			const { client, crashed } = await watchRenderer(headless(), url);
			const stalled = failure(
				name,
				'await page.evaluate(() => { document.title = "code-started"; }); return await page.evaluate(() => new Promise(() => {}));',
			);
			// Crash the renderer only once the code runs: a crash that beats the code says so instead.
			let codeStarted = false;
			for (const deadline = Date.now() + 10_000; !codeStarted && Date.now() < deadline;) {
				const { result } = await client.send("Runtime.evaluate", {
					expression: "document.title",
					returnByValue: true,
				});
				codeStarted = result.value === "code-started";
				if (!codeStarted) await Bun.sleep(25);
			}
			expect(codeStarted).toBe(true);
			void client.send("Page.crash").catch(() => undefined);
			await crashed;
			const failed = await stalled;
			expect(failed).toContain("Browser tab's renderer crashed during this run");
			expect(failed).toContain(RELOADED);
			expect(await run(name, TITLE)).toBe(name);
		});
	});

	it("keeps a crashed tab busy while the failing call reloads it", async () => {
		await withTab({}, async (name, url) => {
			const tab = workerTab(name);
			await crashRenderer(url);
			const recycling = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			// The recycle terminates the crashed page's worker before starting a new one: hold it there.
			const terminateSpy = afterTerminate(tab.worker, async () => {
				recycling.resolve();
				await resume.promise;
			});
			try {
				const failed = failure(name, "return 1;");
				await recycling.promise;
				expect(await failure(name, "return 2;")).toContain("is busy");
				resume.resolve();
				expect(await failed).toContain(RELOADED);
			} finally {
				resume.resolve();
				terminateSpy.mockRestore();
			}
			expect(await run(name, TITLE)).toBe(name);
		});
	});

	it("closes a tab whose page crashes again as it reloads", async () => {
		await withTab({}, async (name, url) => {
			const { client } = await watchRenderer(headless(), url);
			// chrome://crash kills the renderer on every load, so reattaching cannot bring the page back. The call
			// fails the same way whether the crash lands under it or just before it.
			const failed = failure(name, "await wait(5_000);");
			void client.send("Page.navigate", { url: "chrome://crash" }).catch(() => undefined);
			expect(await failed).toContain("the tab could not be reattached and was closed");
			expect(getTab(name)).toBeUndefined();
		});
	});

	it("answers a run whose page crashes as its result is put together", async () => {
		await withTab({}, async name => {
			// The run returns while its navigation is still under way; the crash lands while the worker reads the
			// page's title for the result, or after the result went out, when the next call meets it.
			const first = await failure(name, 'void page.goto("chrome://crash").catch(() => undefined);');
			const outcome = getTab(name) ? await failure(name, "return 1;") : first;
			expect(outcome).toContain("the tab could not be reattached and was closed");
		});
	});

	it("brings back a settle-frozen tab whose renderer crashed", async () => {
		const owner = `crashed-frozen-owner-${crypto.randomUUID()}`;
		await withTab({ ownerSessionId: owner }, async (name, url) => {
			expect(await freezeTabsForOwner(owner)).toBe(1);
			await crashRenderer(url);
			expect(await failure(name, "return 1;")).toContain(RELOADED);
			expect(await run(name, `await page.evaluate(() => new Promise(requestAnimationFrame)); ${TITLE}`)).toBe(name);
		});
	});

	it("reports the reload when an open navigates a tab whose renderer crashed", async () => {
		await withTab({}, async (name, url) => {
			await crashRenderer(url);
			const reopened = await acquireTab(name, headless(), { url, timeoutMs: 30_000 });
			expect(reopened.created).toBe(false);
			expect(reopened.note).toContain("This tab's renderer had crashed");
			expect(reopened.tab.info.title).toBe(name);
		});
	});

	it("reports the reload when an open's run reaches the tab before the crash report does", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					relay.holdCrashReport();
					await crashRenderer(url, browser);
					// The worker's copy of the report waits in the relay before the open starts.
					await relay.crashReportHeld;
					const reopened = await acquireTab(name, browser, { url, timeoutMs: 30_000 });
					// The open reached the worker first. Its first command is the browser-answered barrier, which the report
					// then answers; a navigation sent to the dead page instead took Chromium down (SIGTRAP).
					expect(relay.releasedBy).toBe("Target.getTargetInfo");
					expect(reopened.created).toBe(false);
					expect(reopened.note).toContain("This tab's renderer had crashed");
					expect(reopened.tab.info.title).toBe(name);
				});
			});
		});
	});

	it("says a call that reaches the tab before the crash report did not run its code", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					relay.holdCrashReport();
					await crashRenderer(url, browser);
					await relay.crashReportHeld;
					const failed = await failure(name, "return 1;");
					expect(relay.releasedBy).toBe("Target.getTargetInfo");
					// The report answered the barrier, so the code never started (a crash under running code says "during").
					expect(failed).toContain(
						"Browser tab's renderer crashed before this run's code started, so its code did not run",
					);
					expect(failed).toContain(RELOADED);
					expect(await run(name, TITLE)).toBe(name);
				});
			});
		});
	});

	it("reports the crash when a run's navigation reaches Chromium after the renderer crashed", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					const next = `data:text/html,<title>${name}-next</title>`;
					relay.holdNavigation();
					const call = failure(name, `await tab.goto(${JSON.stringify(next)});`);
					// The run's barrier was answered and its code sent the navigation; the renderer crashes after both.
					await relay.navigationHeld;
					await crashRenderer(url, browser);
					await relay.crashReportHeld;
					// Chromium gets the navigation after the crash, and the worker gets the crash report after that.
					relay.release();
					const failed = await call;
					// Before, this order took the whole headless Chromium down (SIGTRAP): omp's stealth script added a frame.
					expect(browser.browser.connected).toBe(true);
					expect(failed).toContain("Browser tab's renderer crashed during this run");
					expect(failed).toContain(RELOADED);
					expect([name, `${name}-next`]).toContain(String(await run(name, TITLE)));
				});
			});
		});
	});

	it("reports the crash when a navigation reaches a crashed tab whose own init script adds a frame", async () => {
		// The tab's document-start script adds a frame to the new document, as omp's stealth script once did. Headless
		// Chromium can still exit (SIGTRAP) in this order; this row does not say whether it does, only that the call
		// reports the crash instead of returning as if nothing happened.
		expect(await crashUnderNavigationWithInitScript("iframe")).toContain(
			"Browser tab's renderer crashed during this run",
		);
	});

	it("reports the crash the same way when the tab's init script adds an element that is not a frame", async () => {
		expect(await crashUnderNavigationWithInitScript("div")).toContain(
			"Browser tab's renderer crashed during this run",
		);
	});

	it("fails a call whose page is closed while it waits for its first answer, and releases the tab", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					// Control: the same call through the relay, with nothing held, returns its value.
					expect(await run(name, "return 714;")).toBe(714);
					relay.dropNextAnswer();
					const call = failure(name, "return 714;");
					// The run sends the page a command first, and the relay drops its answer. The page then closes under the
					// run: whatever the run waits on, the code must not run as if nothing happened.
					expect(await Promise.race([relay.droppedCommandSent.then(() => true), call.then(() => false)])).toBe(
						true,
					);
					const target = await browser.browser.waitForTarget(candidate => candidate.url() === url, {
						timeout: 5_000,
					});
					await (await target.page())?.close();
					// Chromium ends the worker's session and destroys the target: the code must not run as if nothing happened.
					const failed = await call;
					expect(failed).toMatch(
						/omp lost its connection to this tab's page \(Chrome [^)]+\) before this call, so its code did not run/,
					);
					expect(failed).toContain("released the tab");
					expect(getTab(name)).toBeUndefined();
				});
			});
		});
	});

	it("opens a new page when an open reuses a tab whose page Chrome closed", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					// Control: an open of the live tab reuses it.
					const live = await acquireTab(name, browser, { timeoutMs: 5_000 });
					expect(live.created).toBe(false);
					expect(live.tab.info.title).toBe(name);
					const { targetId } = live.tab.info;
					const destroyed = relay.toWorker(
						frame => frame.includes('"Target.targetDestroyed"') && frame.includes(targetId),
					);
					const target = await browser.browser.waitForTarget(candidate => candidate.url() === url, {
						timeout: 5_000,
					});
					await (await target.page())?.close();
					// The worker's connection carries Chrome's report before the open starts.
					await destroyed;
					const reopened = await acquireTab(name, browser, { timeoutMs: 5_000 });
					expect(reopened.created).toBe(true);
					expect(reopened.tab.info.targetId).not.toBe(targetId);
					expect(reopened.note).toContain(`Tab ${JSON.stringify(name)}'s page closed outside omp`);
					expect(await run(name, "return 983;")).toBe(983);
				});
			});
		});
	});

	it("opens a tab again when an open that navigates it reaches the worker before the report that its page closed", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					relay.holdCloseReport();
					const target = await browser.browser.waitForTarget(candidate => candidate.url() === url, {
						timeout: 5_000,
					});
					await (await target.page())?.close();
					// The worker's copy of Chrome's report waits in the relay before the open starts.
					await relay.closeReportHeld;
					const next = `data:text/html,<title>${name}-next</title>`;
					const outcome = await acquireTab(name, browser, { url: next, timeoutMs: 10_000 }).catch(
						(error: unknown) => String(error),
					);
					// The open's first command to the page is the browser-answered barrier, which the report then answers.
					expect(relay.releasedBy).toBe("Target.getTargetInfo");
					if (typeof outcome === "string") throw new Error(`The open failed: ${outcome}`);
					expect(outcome.created).toBe(true);
					expect(outcome.note).toContain(`Tab ${JSON.stringify(name)}'s page closed outside omp`);
					expect(outcome.tab.info.title).toBe(`${name}-next`);
				});
			});
		});
	});

	it("opens a tab again when its worker does not answer an open and Chrome no longer lists its page", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					const { targetId } = workerTab(name);
					// From Chrome's report that the page closed on, nothing reaches the worker, so it cannot answer.
					relay.holdCloseReport({ untilRelease: true });
					const target = await browser.browser.waitForTarget(candidate => candidate.url() === url, {
						timeout: 5_000,
					});
					await (await target.page())?.close();
					await relay.closeReportHeld;
					// Control: omp's own connection to the browser no longer lists the page.
					let listed = true;
					for (const deadline = Date.now() + 5_000; listed && Date.now() < deadline;) {
						listed = browser.browser.targets().includes(target);
						if (listed) await Bun.sleep(25);
					}
					expect(listed).toBe(false);
					const reopened = await acquireTab(name, browser, { timeoutMs: 10_000 });
					expect(reopened.created).toBe(true);
					expect(reopened.tab.info.targetId).not.toBe(targetId);
					expect(reopened.note).toContain(
						`Tab ${JSON.stringify(name)}'s page closed outside omp (its worker did not answer)`,
					);
					expect(await run(name, "return 983;")).toBe(983);
				});
			});
		});
	});

	it("stops an open at once when it is aborted while the tab's worker does not answer it", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					const { targetId } = workerTab(name);
					// From Chrome's report that the page closed on, nothing reaches the worker, so it cannot answer.
					relay.holdCloseReport({ untilRelease: true });
					const target = await browser.browser.waitForTarget(candidate => candidate.url() === url, {
						timeout: 5_000,
					});
					await (await target.page())?.close();
					await relay.closeReportHeld;
					const controller = new AbortController();
					const startedAt = Date.now();
					const open = acquireTab(name, browser, { timeoutMs: 10_000, signal: controller.signal }).then(
						() => "reused or opened",
						(error: unknown) => error,
					);
					setTimeout(() => controller.abort(), 100);
					const outcome = await open;
					const elapsedMs = Date.now() - startedAt;
					expect(outcome).toBeInstanceOf(ToolAbortError);
					// The open did not wait out the 2 s it gives the worker to answer.
					expect(elapsedMs).toBeLessThan(1_500);
					// The aborted open left the tab as it was.
					expect(workerTab(name).info.targetId).toBe(targetId);
					relay.release();
				});
			});
		});
	});

	it("fails a call in flight when omp's connection to Chrome closes under it, and the next call works", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async name => {
					const marked = 'await page.evaluate(() => "relay-marker");';
					// Control: the same page call through the relay, with nothing closed, returns.
					expect(await run(name, `${marked} return 714;`)).toBe(714);
					relay.closeAfterAnswer("relay-marker");
					const call = failure(name, `${marked} await wait(3_000); return 714;`);
					await relay.closed;
					// The worker's connection closed while the code waited, after its page call was answered; Chromium and the
					// page stay up.
					const failed = await call;
					expect(failed).toContain(
						"omp lost its connection to this tab's page (omp's connection to Chrome closed) during this call",
					);
					expect(failed).toContain("the next call works");
					expect(await run(name, TITLE)).toBe(name);
				});
			});
		});
	});

	it("says the next call tries to reattach when an open reuses a tab whose worker thread lost its connection to Chrome", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async name => {
					const { targetId, worker } = workerTab(name);
					expect(worker.mode).toBe("worker");
					// The worker's connection ends while the tab is idle; Chromium and the page stay up.
					relay.dropConnection();
					const reused = await acquireTab(name, browser, { timeoutMs: 10_000 });
					expect(reused.created).toBe(false);
					expect(reused.note).toContain("omp had lost its connection to this tab's page (");
					expect(reused.note).toContain(
						"The next call tries to reattach to the same page, without reloading it, on a new worker before it runs",
					);
					expect(reused.note).toContain("if that fails, the call fails and releases the tab");
					expect(reused.tab.info.targetId).toBe(targetId);
					expect(await run(name, TITLE)).toBe(name);
				});
			});
		});
	});

	it("says the next call releases the tab when an open reuses a tab whose inline worker lost its connection to Chrome", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				const name = `tab-${crypto.randomUUID()}`;
				try {
					// Worker threads that fail to start put the tab on the inline worker. bun runs a file's tests one at a
					// time, so no other tab starts while `Worker` is replaced.
					const workerDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
					Object.defineProperty(globalThis, "Worker", {
						...workerDescriptor,
						value: function UnavailableWorker(): never {
							throw new Error("Worker threads unavailable");
						},
					});
					try {
						await acquireTab(name, browser, { url: `data:text/html,<title>${name}</title>`, timeoutMs: 30_000 });
					} finally {
						Object.defineProperty(globalThis, "Worker", workerDescriptor);
					}
					expect(workerTab(name).worker.mode).toBe("inline");
					relay.dropConnection();
					const reused = await acquireTab(name, browser, { timeoutMs: 10_000 });
					expect(reused.created).toBe(false);
					expect(reused.note).toContain("omp had lost its connection to this tab's page (");
					expect(reused.note).toContain(
						"This tab runs on an inline worker, which omp cannot replace, so the next call fails and releases the tab",
					);
					expect(reused.note).not.toContain("reattach");
					// What the note says: the next call fails, and the tab is gone.
					expect(await failure(name, TITLE)).toContain("so it released the tab");
					expect(getTab(name)).toBeUndefined();
				} finally {
					await releaseTab(name, { kill: true });
				}
			});
		});
	});

	it("reports the reattach when an open navigates a tab whose worker lost its connection to Chrome", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async name => {
					const { targetId } = workerTab(name);
					relay.dropConnection();
					const next = `data:text/html,<title>${name}-next</title>`;
					const reused = await acquireTab(name, browser, { url: next, timeoutMs: 15_000 });
					expect(reused.created).toBe(false);
					// The open's navigation reattached the tab before it ran, and the open says so.
					expect(reused.note).toContain(
						"omp had lost its connection to this tab's page since the last call; it reattached to the same page on a new worker",
					);
					// The loss its check found is not reported again as one for the next call.
					expect(reused.note).not.toContain("The next call");
					expect(reused.tab.info.targetId).toBe(targetId);
					expect(reused.tab.info.title).toBe(`${name}-next`);
				});
			});
		});
	});

	it("reports the reattach when the worker loses its connection between an open's check and its navigation", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async name => {
					const { targetId } = workerTab(name);
					// The open's check sends the worker's first barrier; its navigation's run sends the second, which the
					// relay answers by ending the worker's connection.
					relay.atPageCommand("Target.getTargetInfo", "close", { nth: 2 });
					const next = `data:text/html,<title>${name}-next</title>`;
					const reused = await acquireTab(name, browser, { url: next, timeoutMs: 15_000 });
					// The relay ended the connection at that barrier (an open that sends none never reaches it).
					expect(relay.pageCommandSeen).toBe(true);
					expect(reused.created).toBe(false);
					expect(reused.note).toContain(
						"omp had lost its connection to this tab's page since the last call; it reattached to the same page on a new worker",
					);
					expect(reused.tab.info.targetId).toBe(targetId);
					expect(reused.tab.info.title).toBe(`${name}-next`);
				});
			});
		});
	});

	it("opens a tab again when its worker does not answer the read after an open's navigation and Chrome no longer lists its page", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async (name, url) => {
					const target = await browser.browser.waitForTarget(candidate => candidate.url() === url, {
						timeout: 5_000,
					});
					// From the open's read after its navigation on, nothing reaches the worker, so it cannot answer it.
					relay.atPageCommand("Target.getTargetInfo", "hold", { after: "Page.navigate" });
					const next = `data:text/html,<title>${name}-next</title>`;
					let failed: unknown;
					const open = acquireTab(name, browser, { url: next, timeoutMs: 15_000 }).catch((error: unknown) => {
						failed = error;
						return undefined;
					});
					// The read sends the worker's barrier first; an open that sends none there ends without waiting for it.
					const reached = await Promise.race([relay.pageCommandReached.then(() => true), open.then(() => false)]);
					expect(reached).toBe(true);
					await (await target.page())?.close();
					const reopened = await open;
					if (!reopened) throw new Error(`The open failed: ${String(failed)}`);
					expect(reopened.created).toBe(true);
					expect(reopened.note).toContain(
						`Tab ${JSON.stringify(name)}'s page closed outside omp (its worker did not answer)`,
					);
					expect(reopened.tab.info.title).toBe(`${name}-next`);
				});
			});
		});
	});

	it("says the next call reattaches when the worker loses its connection to Chrome after an open's navigation", async () => {
		await withOwnBrowser(async browser => {
			await withRelay(browser, async relay => {
				await withTab({ browser }, async name => {
					const { targetId } = workerTab(name);
					// The open's read after its navigation sends a barrier, which the relay answers by ending the worker's
					// connection.
					relay.atPageCommand("Target.getTargetInfo", "close", { after: "Page.navigate" });
					const next = `data:text/html,<title>${name}-next</title>`;
					const reused = await acquireTab(name, browser, { url: next, timeoutMs: 15_000 });
					// The relay ended the connection at that barrier (an open that sends none never reaches it).
					expect(relay.pageCommandSeen).toBe(true);
					expect(reused.created).toBe(false);
					expect(reused.note).toContain("omp had lost its connection to this tab's page (");
					expect(reused.note).toContain("The next call tries to reattach to the same page");
					expect(reused.tab.info.targetId).toBe(targetId);
					expect(await run(name, TITLE)).toBe(`${name}-next`);
				});
			});
		});
	});

	it("starts a call's code at once while the page's renderer is busy in script", async () => {
		const busy = Promise.withResolvers<number>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				if (new URL(req.url).pathname === "/busy") busy.resolve(Date.now());
				return new Response("<title>busy-renderer</title>", { headers: { "content-type": "text/html" } });
			},
		});
		try {
			await withTab({ url: `http://127.0.0.1:${server.port}/` }, async name => {
				// The page asks the test's server for /busy, then runs a 6 s busy loop in Chromium's renderer.
				await run(
					name,
					'await page.evaluate(() => { setTimeout(() => { const ping = new XMLHttpRequest(); ping.open("GET", "/busy", false); ping.send(); const end = Date.now() + 6000; while (Date.now() < end) {} }, 300); }); return 0;',
				);
				// The loop starts once that request is answered. Each time below is read on this process's clock, which the
				// tab workers share.
				const busySince = await busy.promise;
				const [started, answered] = (await run(
					name,
					"const started = Date.now(); await page.evaluate(() => 1); return [started, Date.now()];",
					30_000,
				)) as [number, number];
				// The run's barrier is answered by the browser, not by the busy renderer, so the code started at once.
				expect(started - busySince).toBeLessThan(2_500);
				// Control: the renderer was busy when the code started, so its own page call waited.
				expect(answered - started).toBeGreaterThan(2_500);
			});
		} finally {
			server.stop(true);
		}
	}, 60_000);

	it("leaves a tab closed while its crashed page is being reattached closed", async () => {
		const launched = headless();
		const name = `crashed-closed-${crypto.randomUUID()}`;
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
			const tab = workerTab(name);
			await crashRenderer(url);
			const crashedWorker = tab.worker;
			let released: Promise<boolean> | undefined;
			// The reattach terminates the crashed page's worker before starting a new one: close the tab right then.
			const terminateSpy = afterTerminate(crashedWorker, async () => {
				released ??= releaseTab(name, { kill: false });
			});
			try {
				const outcome = await failure(name, "return 1;");
				await released;
				expect(outcome).toContain("was closed");
				expect(tab.state).toBe("dead");
				expect(tab.worker).toBe(crashedWorker);
			} finally {
				terminateSpy.mockRestore();
			}
		} finally {
			await releaseTab(name, { kill: false });
			await userPage.close().catch(() => undefined);
		}
	});

	it("leaves a tab reopened under the same name alone when the closed one's reattach fails", async () => {
		await withTab({}, async (name, url) => {
			const tab = workerTab(name);
			await crashRenderer(url);
			let reopening = false;
			// The reattach terminates the crashed page's worker first: close the tab (its page goes with it) and open
			// a new one under the same name right then, so the reattach finds no page. The close terminates it again.
			const terminateSpy = afterTerminate(tab.worker, async () => {
				if (reopening) return;
				reopening = true;
				await releaseTab(name, { kill: true });
				await acquireTab(name, headless(), { url: `data:text/html,<title>${name}-new</title>`, timeoutMs: 30_000 });
			});
			try {
				expect(await failure(name, "return 1;")).toContain("was closed");
			} finally {
				terminateSpy.mockRestore();
			}
			const replacement = getTab(name);
			expect(replacement).not.toBe(tab);
			expect(replacement?.state).toBe("alive");
			expect(await run(name, TITLE)).toBe(`${name}-new`);
		});
	});

	it("reattaches to a page Puppeteer has not listed yet because its URL is still empty", async () => {
		const loadGate = Promise.withResolvers<void>();
		const server = Bun.serve({
			port: 0,
			fetch: async () => {
				await loadGate.promise;
				return new Response("<title>late-commit</title>", { headers: { "content-type": "text/html" } });
			},
		});
		const browser = headless();
		const opener = await browser.browser.newPage();
		try {
			await withTab({}, async (name, url) => {
				const tab = workerTab(name);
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
				await crashRenderer(url);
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
				let failed: string;
				try {
					failed = await failure(name, "return 1;");
				} finally {
					globalThis.Worker = RealWorker;
				}
				expect(failed).toContain(RELOADED);
				// The worker that looked the page up adopted it; an inline fallback would retry after the load committed.
				expect(getTab(name)).toMatchObject({ worker: { mode: "worker" } });
				expect(await run(name, TITLE)).toBe("late-commit");
			});
		} finally {
			await opener.close().catch(() => undefined);
			server.stop(true);
		}
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("closing an OMP-owned page", () => {
	it("closes the page by id when its worker reports closed without closing it", async () => {
		const name = `unconfirmed-close-${crypto.randomUUID()}`;
		try {
			await acquireTab(name, headless(), { timeoutMs: 30_000 });
			const tab = workerTab(name);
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
			expect(await liveTargetIds()).not.toContain(targetId);
		} finally {
			await releaseTab(name, { kill: true });
		}
	});
});
