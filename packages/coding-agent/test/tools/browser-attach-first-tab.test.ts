/**
 * The wait an attach makes for the target an open names (`pickElectronTarget`, `attach.ts`):
 * - no page is taken at or after the attach deadline, the first look and the relay's selected tab
 *   included, and each read and listing ends by it,
 * - a tab omp cannot read whole (its frame, its URL or its title: a read that fails, or does not answer
 *   by the deadline) is named in a refusal and never replaced by a different tab,
 * - a tab that navigates while omp reads it, or after its reads while other tabs are read, is refused,
 *   never taken by what it showed before; a tab that reaches the target during its read is read again,
 * - the tab taken has its title read once more after every tab was read, and is refused and named when
 *   its URL changed or its title no longer holds the target it held,
 * - the relay's selected tab is checked once attached: its URL, and its title when the title held the
 *   target, must still hold the target; its URL is read again after its title, a tab that navigated
 *   during that read is refused with the title it shows now, and a refusal names what /json listed,
 * - several readable tabs that match equally: the first is taken and the result names them all, the tab
 *   taken with the title it showed last,
 * - an attach without a target applies the skip filter by URL before any title read, bounds each title
 *   read and refuses, naming it, a tab whose read hangs, the filter's last tab included; the open's
 *   deadline cuts each step's budget,
 * - a refusal names the tab: a first-tab wait that sees none names the target, and a discarded relay tab
 *   is named by id, title and URL,
 * - a closed DevTools connection is reported at once, on every path, a connection closed before the
 *   attach included, and names every page the attach had: the tabs the browser listed, before omp read
 *   them, and the relay's last /json listing, while omp waits for a match there,
 * - a tab that exists but has not committed its first document is waited for, while a browser whose
 *   pages have all committed still refuses a name it does not have at once,
 * - a caller timeout shorter than the attach deadline names the target and the pages found so far, and
 *   an open's timeout names the attach's step and the target, or that it has none.
 *
 * The join attaches only the tabs a target names when it names any (attach.ts `namedTargets`), so a row whose
 * tab changes while "another tab is read" makes that other tab match the target too.
 */

import { expect, test, vi } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import {
	findFreeCdpPort,
	gracefulKillTreeOnce,
	pickElectronTarget,
} from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import {
	ensureChromiumExecutable,
	loadPuppeteer,
	puppeteerTimeoutError,
	RENDERER_PRIORITY_ARGS,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { Browser, Dialog, Page, Target } from "puppeteer-core";
import { chromiumAvailable, chromiumDevToolsListening } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

function pageFixture(id: string, url: string) {
	const target = { _targetId: id, type: () => "page", url: () => url, page: async () => page } as unknown as Target;
	const page = { target: () => target, url: () => url, title: async () => "" } as unknown as Page;
	return { target, page };
}

function titledFixture(id: string, url: string, title: string) {
	const target = { _targetId: id, type: () => "page", url: () => url, page: async () => page } as unknown as Target;
	const page = { target: () => target, url: () => url, title: async () => title } as unknown as Page;
	return { target, page };
}

function idOf(page: Page): string {
	return (page.target() as Target & { _targetId: string })._targetId;
}

function idOrError(pending: Promise<Page>): Promise<{ id: string } | { error: string }> {
	return pending.then(
		page => ({ id: idOf(page) }),
		(error: unknown) => ({ error: String(error) }),
	);
}

function errorOf(answer: { id: string } | { error: string } | string): string {
	return typeof answer === "object" && "error" in answer ? answer.error : "";
}

/** A loopback stand-in for the relay's /json, listing `entries`. */
function relayListing(entries: Array<{ id: string; url: string; title: string; active?: string; discarded?: string }>) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json(entries.map(entry => ({ ...entry, type: "page" }))),
	});
}

/** A browser with no tab at first, then its first tab, then whatever a later look finds. */
function openingFirstPage(initial: Target, laterTargets: Target[], onFirstTarget?: () => void): Browser {
	let enumeration = 0;
	return {
		targets: () => {
			switch (++enumeration) {
				case 1:
					return [];
				case 2:
					return [initial];
				default:
					return laterTargets;
			}
		},
		pages: async () => [],
		waitForTarget: async () => {
			onFirstTarget?.();
			return initial;
		},
	} as unknown as Browser;
}

for (const afterDeadline of [false, true]) {
	test(`the first attach ${afterDeadline ? "refuses" : "takes"} a page delivered ${afterDeadline ? "after" : "inside"} its deadline`, async () => {
		const first = pageFixture("blank", "about:blank");
		const wanted = pageFixture("wanted", "http://127.0.0.1/wanted");
		const lookStarted = Promise.withResolvers<void>();
		const attach = Promise.withResolvers<Page>();
		const targetPage = vi.spyOn(wanted.target, "page").mockImplementation(() => {
			lookStarted.resolve();
			return attach.promise;
		});
		const began = Date.now();
		let clock = began;
		const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
		const browser = openingFirstPage(first.target, [wanted.target], () => {
			clock = began + 9_700;
		});
		const selecting = pickElectronTarget(browser, { matcher: "/wanted" }).then(
			page => ({ page }),
			(error: unknown) => ({ error: String(error) }),
		);
		try {
			const before = await Promise.race([lookStarted.promise.then(() => "looking"), selecting]);
			expect(before, "UNKNOWN: the attach never looked a second time").toBe("looking");
			clock = began + (afterDeadline ? 10_001 : 9_999);
			attach.resolve(wanted.page);
			const answer = await selecting;
			if (afterDeadline) {
				expect(answer, "a page delivered past the 10 s attach deadline is not borrowed").toHaveProperty("error");
				expect("error" in answer ? answer.error : "").toContain("attach deadline");
			} else {
				expect(answer).toEqual({ page: wanted.page });
			}
		} finally {
			attach.resolve(wanted.page);
			await selecting;
			now.mockRestore();
			targetPage.mockRestore();
		}
	}, 30_000);
}

for (const readable of [true, false]) {
	test(`the wait ${readable ? "takes the first matching tab" : "refuses an unreadable match instead of another tab"}`, async () => {
		const first = pageFixture("blank", "about:blank");
		const preferred = pageFixture("preferred", "http://127.0.0.1/wanted/one");
		const alternate = pageFixture("alternate", "http://127.0.0.1/wanted/two");
		const targetPage = vi.spyOn(preferred.target, "page");
		if (!readable) targetPage.mockResolvedValue(null);
		const browser = openingFirstPage(first.target, [preferred.target, alternate.target]);
		try {
			const answer = await pickElectronTarget(browser, {
				matcher: "/wanted",
				signal: AbortSignal.timeout(2_500),
			}).then(
				page => ({ id: (page.target() as Target & { _targetId: string })._targetId }),
				(error: unknown) => ({ error: String(error) }),
			);
			expect(targetPage, "UNKNOWN: the second look never tried the competing tab").toHaveBeenCalled();
			if (readable) {
				expect(answer).toEqual({ id: "preferred" });
			} else {
				expect(answer, "a tab omp cannot read may be the match, so the attach is refused").toHaveProperty("error");
				const error = "error" in answer ? answer.error : "";
				expect(error).toContain("not ready");
				expect(error, "the refusal names the target").toContain('matching "/wanted"');
				expect(error, "and the tab").toContain("- preferred ");
			}
		} finally {
			targetPage.mockRestore();
		}
	}, 30_000);
}

for (const losesUrl of [false, true]) {
	test(`the wait ${losesUrl ? "refuses and names a matching tab whose URL cannot be read once its title is read" : "takes a matching tab whose URL it reads"}`, async () => {
		const loading = pageFixture("loading", ":");
		const preferred = pageFixture("preferred", "http://127.0.0.1/wanted/one");
		const alternate = pageFixture("alternate", "http://127.0.0.1/wanted/two");
		let looked = false;
		let detached = false;
		// The frame answers while omp attaches and reads the URL; its title read answers, and the frame is gone by
		// the URL read after it.
		const url = vi.spyOn(preferred.page, "url").mockImplementation(() => {
			if (detached) throw new Error("Frame detached");
			return "http://127.0.0.1/wanted/one";
		});
		const title = vi.spyOn(preferred.page, "title").mockImplementation(async () => {
			if (losesUrl && looked) detached = true;
			return "Wanted one";
		});
		const browser = {
			targets: () => (looked ? [preferred.target, alternate.target] : [loading.target]),
		} as unknown as Browser;
		try {
			const answer = await pickElectronTarget(browser, {
				matcher: "/wanted",
				onWaiting: note => {
					if (note) looked = true;
				},
				signal: AbortSignal.timeout(5_000),
			}).then(
				page => ({ id: (page.target() as Target & { _targetId: string })._targetId }),
				(error: unknown) => ({ error: String(error) }),
			);
			expect(looked && title.mock.calls.length > 0, "UNKNOWN: the tab was not read once the wait began").toBe(true);
			if (losesUrl) {
				expect(detached, "UNKNOWN: the frame never went away").toBe(true);
				expect(answer, "a tab omp cannot read is never replaced by a different tab").toHaveProperty("error");
				const error = "error" in answer ? answer.error : "";
				expect(error).toContain("not ready");
				expect(error, "the refusal names the target").toContain('matching "/wanted"');
				expect(error, "and the tab").toContain("- preferred ");
				expect(error, "and why: its URL read failed").toContain("omp could not read its URL");
			} else {
				expect(answer).toEqual({ id: "preferred" });
			}
		} finally {
			url.mockRestore();
			title.mockRestore();
		}
	}, 30_000);
}

for (const late of [false, true]) {
	test(`the first look ${late ? "refuses" : "takes"} a match read ${late ? "after" : "inside"} the attach deadline`, async () => {
		const wanted = pageFixture("wanted", "http://127.0.0.1/wanted");
		const reading = Promise.withResolvers<void>();
		const attach = Promise.withResolvers<Page>();
		const targetPage = vi.spyOn(wanted.target, "page").mockImplementation(() => {
			reading.resolve();
			return attach.promise;
		});
		const began = Date.now();
		let clock = began;
		const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
		// The browser already has the tab, committed: the first look finds it and no wait is needed.
		const browser = { targets: () => [wanted.target] } as unknown as Browser;
		const selecting = pickElectronTarget(browser, { matcher: "/wanted" }).then(
			page => ({ page }),
			(error: unknown) => ({ error: String(error) }),
		);
		try {
			const before = await Promise.race([reading.promise.then(() => "reading"), selecting]);
			expect(before, "UNKNOWN: the first look never read the tab").toBe("reading");
			clock = began + (late ? 10_001 : 9_999);
			attach.resolve(wanted.page);
			const answer = await selecting;
			if (late) {
				expect(answer, "a tab read past the 10 s attach deadline is not borrowed").toHaveProperty("error");
				expect("error" in answer ? answer.error : "").toContain("attach deadline");
			} else {
				expect(answer).toEqual({ page: wanted.page });
			}
		} finally {
			attach.resolve(wanted.page);
			await selecting;
			now.mockRestore();
			targetPage.mockRestore();
		}
	}, 30_000);
}

for (const held of [false, true]) {
	test(`a look ${held ? "whose tab never answers ends by the attach deadline" : "takes a tab that answers with time left"}`, async () => {
		const loading = pageFixture("loading", ":");
		const wanted = pageFixture("wanted", "http://127.0.0.1/wanted");
		const reading = Promise.withResolvers<void>();
		const attach = Promise.withResolvers<Page>();
		const targetPage = vi.spyOn(wanted.target, "page").mockImplementation(() => {
			reading.resolve();
			return attach.promise;
		});
		const realNow = Date.now.bind(Date);
		let offset = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		let looked = false;
		let shiftedAt = 0;
		const browser = { targets: () => [looked ? wanted.target : loading.target] } as unknown as Browser;
		const selecting = pickElectronTarget(browser, {
			matcher: "/wanted",
			onWaiting: note => {
				// The first wait starts 500 ms before the deadline.
				if (note && !looked) {
					looked = true;
					offset = 9_500;
					shiftedAt = performance.now();
				}
			},
		}).then(
			page => ({ page }),
			(error: unknown) => ({ error: String(error) }),
		);
		try {
			const before = await Promise.race([
				reading.promise.then(() => "reading"),
				selecting,
				Bun.sleep(5_000).then(() => "watchdog"),
			]);
			expect(before, "UNKNOWN: the second look never read the tab").toBe("reading");
			if (!held) attach.resolve(wanted.page);
			const answer = await Promise.race([selecting, Bun.sleep(2_000).then(() => "still waiting" as const)]);
			const elapsed = performance.now() - shiftedAt;
			if (held) {
				expect(answer, "a read that outlives the deadline does not hold the attach").toHaveProperty("error");
				expect(elapsed).toBeLessThan(1_500);
				const error = typeof answer === "object" && "error" in answer ? answer.error : "";
				expect(error).toContain("not ready");
				expect(error, "the refusal names the target").toContain('matching "/wanted"');
				expect(error, "and the tab").toContain("- wanted ");
			} else {
				expect(answer).toEqual({ page: wanted.page });
			}
		} finally {
			attach.resolve(wanted.page);
			await selecting;
			now.mockRestore();
			targetPage.mockRestore();
		}
	}, 30_000);
}

/** A connected Chromium that starts with no window, and an HTTP start page whose response is held. */
async function withConnectedChromium(
	body: (rig: {
		cdpUrl: string;
		start: string;
		browser: Browser;
		requested: Promise<void>;
		release: () => void;
		committed: Promise<void>;
		/** Open the tab; `app` replaces the default, the start page as `target`. */
		open: (
			timeoutSeconds: number,
			app?: { cdp_url: string; target?: string },
		) => Promise<{ result: unknown } | { error: unknown }>;
		location: () => Promise<unknown>;
		beganWaiting: Promise<"waiting">;
	}) => Promise<void>,
): Promise<void> {
	const executable = await ensureChromiumExecutable();
	if (!executable) throw new Error("Expected a Chromium executable");
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-first-tab-"));
	const port = await findFreeCdpPort();
	const cdpUrl = `http://127.0.0.1:${port}`;
	const requested = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const committed = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/committed") {
				committed.resolve();
				return new Response(null, { status: 204 });
			}
			if (pathname !== "/") return new Response(null, { status: 404 });
			requested.resolve();
			await release.promise;
			return new Response("<title>First page</title><script>fetch('/committed')</script>", {
				headers: { "content-type": "text/html" },
			});
		},
	});
	const start = new URL("/", server.url).href;
	const child = Bun.spawn(
		[
			executable,
			"--headless=new",
			"--no-sandbox",
			"--no-startup-window",
			"--no-first-run",
			"--use-mock-keychain",
			...RENDERER_PRIORITY_ARGS,
			`--user-data-dir=${root}`,
			`--remote-debugging-port=${port}`,
		],
		{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
	);
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "browser.enabled": true, "browser.headless": true }),
	};
	const prelude = createBrowserPrelude(session);
	const name = `first-tab-${crypto.randomUUID()}`;
	const context = { session, toolCallId: "first-tab" };
	const signal = new AbortController();
	try {
		await chromiumDevToolsListening(child);
		const handle = await acquireBrowser({ kind: "connected", cdpUrl }, { cwd: process.cwd() });
		try {
			if (!("browser" in handle)) throw new Error("Expected a Puppeteer browser");
			const beganWaiting = Promise.withResolvers<"waiting">();
			const waitForTarget = handle.browser.waitForTarget.bind(handle.browser);
			// Observe the real waiter starting, without replacing what it does.
			const observer = vi.spyOn(handle.browser, "waitForTarget").mockImplementation((predicate, options) => {
				const waiting = waitForTarget(predicate, options);
				beganWaiting.resolve("waiting");
				return waiting;
			});
			try {
				await body({
					cdpUrl,
					start,
					browser: handle.browser,
					requested: requested.promise,
					release: () => release.resolve(),
					committed: committed.promise,
					open: (timeoutSeconds, app) =>
						prelude
							.invoke(
								{
									action: "open",
									name,
									app: app ?? { cdp_url: cdpUrl, target: start },
									timeout: timeoutSeconds,
								},
								{ ...context, signal: signal.signal },
							)
							.then(
								result => ({ result }),
								(error: unknown) => ({ error }),
							),
					location: async () =>
						(
							await prelude.invoke(
								{ action: "run", name, code: "return await tab.evaluate(() => location.href);" },
								context,
							)
						).details,
					beganWaiting: beganWaiting.promise,
				});
			} finally {
				observer.mockRestore();
				signal.abort();
				await prelude.invoke({ action: "close", name }, context).catch(() => {});
			}
		} finally {
			await releaseBrowser(handle, { kill: false });
		}
	} finally {
		release.resolve();
		server.stop(true);
		await gracefulKillTreeOnce(child.pid);
		await child.exited;
		await fs.rm(root, { recursive: true, force: true });
	}
}

for (const committedFirst of [true, false]) {
	const what = committedFirst
		? "its first tab's document committed before the attach"
		: "its first tab still loading the document the open asks for";
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a connected open attaches to the tab the browser already has, with ${what}`,
		async () => {
			await withConnectedChromium(async rig => {
				const created = await fetch(`${rig.cdpUrl}/json/new?${encodeURIComponent(rig.start)}`, {
					method: "PUT",
					signal: AbortSignal.timeout(5_000),
				});
				expect(created.status, await created.text()).toBe(200);
				// Setup, not the attach: a loaded worker's Chromium can take seconds to request or commit a page.
				await Promise.race([
					rig.requested,
					Bun.sleep(15_000).then(() => {
						throw new Error("UNKNOWN: Chromium never requested the start page within 15 s");
					}),
				]);
				if (committedFirst) {
					rig.release();
					await Promise.race([
						rig.committed,
						Bun.sleep(15_000).then(() => {
							throw new Error("UNKNOWN: the start page never committed within 15 s");
						}),
					]);
				}
				// The test's own client lists the tab first, so the attach finds it on its first look and takes
				// the path for a tab that is still loading, not the wait for a browser's first tab.
				const isPage = (target: Target) => String(target.type()) === "page";
				const listed = await rig.browser.waitForTarget(isPage, { timeout: 5_000 });
				const before = (await listed.page())?.url();
				// A tab that has not committed its first document read ":" in the test harness's runs and "" on a
				// CI runner; the attach's own test for a loading tab takes both.
				const inState = committedFirst ? before === rig.start : before === "" || before === ":";
				expect(inState, `UNKNOWN: the tab is not in the state this row tests (URL ${JSON.stringify(before)})`).toBe(
					true,
				);
				// Real time, deliberately: the rows measure a real Chromium against the attach's own
				// deadline, and the response the browser waits for is released by this test.
				const opening = rig.open(15);
				const early = await Promise.race([opening, Bun.sleep(2_500).then(() => "pending" as const)]);
				if (!committedFirst) {
					expect(early, "the attach waits for the document its first tab is loading").toBe("pending");
				}
				rig.release();
				const outcome = early === "pending" ? await opening : early;
				expect("error" in outcome ? String(outcome.error) : undefined).toBeUndefined();
				expect(await rig.location()).toMatchObject({ value: rig.start });
			});
		},
		75_000,
	);
}

for (const timeoutSeconds of [25, 5]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`an open whose target never comes ${timeoutSeconds === 25 ? "waits to the 10 s attach deadline, naming the target and the pages found (timeout 25s)" : "ends at the open's own timeout, naming the step, the target and the pages found (timeout 5s)"}`,
		async () => {
			await withConnectedChromium(async rig => {
				const began = performance.now();
				const opening = rig.open(timeoutSeconds);
				expect(await Promise.race([rig.beganWaiting, opening])).toBe("waiting");
				const created = await fetch(`${rig.cdpUrl}/json/new?about:blank`, {
					method: "PUT",
					signal: AbortSignal.timeout(5_000),
				});
				expect(created.status, await created.text()).toBe(200);
				const outcome = await opening;
				const elapsed = performance.now() - began;
				const error = "error" in outcome ? String(outcome.error) : "";
				expect(error, "the open fails").not.toBe("");
				expect(error, "it names the target the open asked for").toContain(rig.start);
				expect(error, "and the page it did find").toContain("about:blank");
				if (timeoutSeconds === 25) {
					// The last look starts inside the deadline and its reads end by it: a title read the deadline cuts
					// short refuses the tab as not ready, naming the deadline, rather than as no match.
					expect(error, "the attach looked until its deadline").toMatch(/within 10s|by the attach deadline/);
					expect(elapsed, "rather than refusing the first tab it found").toBeGreaterThan(9_000);
				} else {
					expect(error, "the open's own timeout ends it").toMatch(
						/Browser open timed out after \d+(?:\.\d+)?ms while opening tab /,
					);
					expect(error, "naming the step and its target").toContain(`for target ${JSON.stringify(rig.start)},`);
					expect(error, "and what the attach waits for").toContain("waiting for a page matching");
				}
			});
		},
		45_000,
	);
}

/**
 * A Chromium that starts with no window, and a DevTools client of the test's own connected to it; `kill` ends
 * Chromium at once (SIGKILL).
 */
async function withBareChromium(
	body: (browser: Browser, cdpUrl: string, kill: () => void) => Promise<void>,
	extraArgs: string[] = [],
): Promise<void> {
	const executable = await ensureChromiumExecutable();
	if (!executable) throw new Error("Expected a Chromium executable");
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-first-tab-bare-"));
	const port = await findFreeCdpPort();
	const cdpUrl = `http://127.0.0.1:${port}`;
	const child = Bun.spawn(
		[
			executable,
			"--headless=new",
			"--no-sandbox",
			"--no-startup-window",
			"--no-first-run",
			"--use-mock-keychain",
			...RENDERER_PRIORITY_ARGS,
			...extraArgs,
			`--user-data-dir=${root}`,
			`--remote-debugging-port=${port}`,
		],
		{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
	);
	try {
		await chromiumDevToolsListening(child);
		const puppeteer = await loadPuppeteer();
		const browser = await puppeteer.connect({ browserURL: cdpUrl, defaultViewport: null });
		try {
			await body(browser, cdpUrl, () => process.kill(child.pid, "SIGKILL"));
		} finally {
			if (browser.connected) await browser.disconnect();
		}
	} finally {
		await gracefulKillTreeOnce(child.pid);
		await child.exited;
		await fs.rm(root, { recursive: true, force: true });
	}
}

function settled(pending: Promise<Page>): Promise<{ page: Page } | { error: string }> {
	return pending.then(
		page => ({ page }),
		(error: unknown) => ({ error: String(error) }),
	);
}

test.skipIf(!CHROMIUM_AVAILABLE)(
	"a closed DevTools connection ends the wait at once",
	async () => {
		await withBareChromium(async (browser, cdpUrl) => {
			expect(await browser.pages(), "UNKNOWN: Chromium started with a page").toHaveLength(0);
			const listedBlank = Promise.withResolvers<void>();
			const listTargets = browser.targets.bind(browser);
			const targets = vi.spyOn(browser, "targets").mockImplementation(() => {
				const listed = listTargets();
				if (listed.some(target => String(target.type()) === "page" && target.url() === "about:blank")) {
					listedBlank.resolve();
				}
				return listed;
			});
			const abort = new AbortController();
			const picked = settled(
				pickElectronTarget(browser, { matcher: "http://127.0.0.1/never-opened", signal: abort.signal }),
			);
			try {
				const opened = await fetch(`${cdpUrl}/json/new?about:blank`, {
					method: "PUT",
					signal: AbortSignal.timeout(5_000),
				});
				expect(opened.status, await opened.text()).toBe(200);
				expect(await Promise.race([listedBlank.promise.then(() => "listed"), picked])).toBe("listed");
				await browser.disconnect();
				expect(browser.connected).toBe(false);
				const disconnected = performance.now();
				const result = await picked;
				const elapsed = performance.now() - disconnected;
				expect("error" in result ? result.error : "").toContain("closed its DevTools connection");
				expect(elapsed, "a browser that is gone cannot deliver the target this open asked for").toBeLessThan(2_000);
			} finally {
				abort.abort();
				await picked;
				targets.mockRestore();
			}
		});
	},
	45_000,
);

test.skipIf(!CHROMIUM_AVAILABLE)(
	"a browser that closes its DevTools connection before its first tab is reported at once",
	async () => {
		await withBareChromium(async browser => {
			expect(await browser.pages(), "UNKNOWN: Chromium started with a page").toHaveLength(0);
			const waiting = Promise.withResolvers<"waiting">();
			const waitForTarget = browser.waitForTarget.bind(browser);
			// Observe the real waiter starting, without replacing what it does.
			const observer = vi.spyOn(browser, "waitForTarget").mockImplementation((predicate, options) => {
				const wait = waitForTarget(predicate, options);
				waiting.resolve("waiting");
				return wait;
			});
			const abort = new AbortController();
			const picked = settled(
				pickElectronTarget(browser, { matcher: "http://127.0.0.1/never-opened", signal: abort.signal }),
			);
			try {
				const before = await Promise.race([waiting.promise, picked, Bun.sleep(5_000).then(() => "watchdog")]);
				expect(before, "UNKNOWN: the attach never waited for the first tab").toBe("waiting");
				await browser.disconnect();
				expect(browser.connected).toBe(false);
				const disconnected = performance.now();
				const result = await picked;
				const elapsed = performance.now() - disconnected;
				expect("error" in result ? result.error : "").toContain("closed its DevTools connection");
				expect(elapsed, "not the miss the whole first-tab wait would report").toBeLessThan(2_000);
			} finally {
				abort.abort();
				await picked;
				observer.mockRestore();
			}
		});
	},
	45_000,
);

for (const disconnect of [false, true]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a tab the relay selects ${disconnect ? "is reported at once when the browser closes its DevTools connection during its frame wait" : "is taken once its frame is ready"}`,
		async () => {
			await withBareChromium(async browser => {
				const wantedUrl = "data:text/html,relay-wanted";
				const page = await browser.newPage();
				await page.goto(wantedUrl);
				const id = (page.target() as Target & { _targetId: string })._targetId;
				// The relay's /json lists the tab, so the attach selects it by its metadata.
				const relay = Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					fetch: () => Response.json([{ id, type: "page", url: wantedUrl, title: "" }]),
				});
				const inFrameWait = Promise.withResolvers<"in frame wait">();
				const realUrl = page.url.bind(page);
				let ready = false;
				const url = vi.spyOn(page, "url").mockImplementation(() => {
					if (ready) return realUrl();
					inFrameWait.resolve("in frame wait");
					throw new Error("Requesting main frame too early!");
				});
				const abort = new AbortController();
				const picked = settled(
					pickElectronTarget(browser, { matcher: wantedUrl, relayJson: relay.url.href, signal: abort.signal }),
				);
				try {
					const before = await Promise.race([
						inFrameWait.promise,
						picked,
						Bun.sleep(5_000).then(() => "watchdog"),
					]);
					expect(before, "UNKNOWN: the attach never waited for the selected tab's frame").toBe("in frame wait");
					const began = performance.now();
					if (disconnect) {
						await browser.disconnect();
						expect(browser.connected).toBe(false);
					} else {
						ready = true;
					}
					const result = await picked;
					const elapsed = performance.now() - began;
					if (disconnect) {
						expect("error" in result ? result.error : "").toContain("closed its DevTools connection");
						expect(elapsed, "not the unready tab the whole frame wait would report").toBeLessThan(2_000);
					} else {
						expect("page" in result && result.page === page).toBe(true);
					}
				} finally {
					abort.abort();
					await picked;
					url.mockRestore();
					relay.stop(true);
				}
			});
		},
		45_000,
	);
}

test.skipIf(!CHROMIUM_AVAILABLE)(
	"a live browser with no tab still uses its whole deadline and reports what it found",
	async () => {
		await withBareChromium(async (browser, cdpUrl) => {
			const abort = new AbortController();
			const began = performance.now();
			const picked = settled(
				pickElectronTarget(browser, { matcher: "http://127.0.0.1/never-opened", signal: abort.signal }),
			);
			try {
				const opened = await fetch(`${cdpUrl}/json/new?about:blank`, {
					method: "PUT",
					signal: AbortSignal.timeout(5_000),
				});
				expect(opened.status, await opened.text()).toBe(200);
				const result = await picked;
				const elapsed = performance.now() - began;
				expect("error" in result ? result.error : "").toContain("about:blank");
				expect(elapsed, "the wait runs to its deadline while the browser can still open a tab").toBeGreaterThan(
					8_000,
				);
				expect(elapsed, "and no further").toBeLessThan(14_000);
			} finally {
				abort.abort();
				await picked;
			}
		});
	},
	45_000,
);

for (const titleRead of ["answers", "fails", "never answers"] as const) {
	const taken = titleRead === "answers";
	test(`a matching tab whose title read ${titleRead} ${taken ? "is taken ahead of a later tab with the same title" : "is named in a refusal, never passed over for a later tab with the same title"}`, async () => {
		const preferred = titledFixture("preferred", "http://127.0.0.1/doc/1", "Wanted Report");
		const alternate = titledFixture("alternate", "http://127.0.0.1/doc/2", "Wanted Report (copy)");
		const title = vi.spyOn(preferred.page, "title");
		if (titleRead === "fails") {
			title.mockRejectedValue(new Error("Execution context was destroyed, most likely because of a navigation."));
		} else if (titleRead === "never answers") {
			title.mockImplementation(() => new Promise<string>(() => {}));
		}
		// The look starts 1 s before the attach deadline, so a title read that never answers is cut within it.
		const realNow = Date.now.bind(Date);
		let offset = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const attach = vi.spyOn(preferred.target, "page").mockImplementation(async () => {
			offset = 9_000;
			return preferred.page;
		});
		const browser = { targets: () => [preferred.target, alternate.target] } as unknown as Browser;
		const began = performance.now();
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher: "Wanted Report", signal: AbortSignal.timeout(5_000) }),
			);
			const elapsed = performance.now() - began;
			expect(title, "UNKNOWN: the attach never read the first tab's title").toHaveBeenCalled();
			if (taken) {
				expect(answer).toEqual({ id: "preferred" });
			} else {
				expect(answer, "a tab whose title omp could not read may be the match").toHaveProperty("error");
				const error = errorOf(answer);
				expect(error).toContain("not ready");
				expect(error, "the refusal names the target").toContain('matching "Wanted Report"');
				expect(error, "and the tab").toContain("- preferred ");
				expect(elapsed, "by the attach deadline").toBeLessThan(2_500);
			}
		} finally {
			title.mockRestore();
			attach.mockRestore();
			now.mockRestore();
		}
	}, 30_000);
}

for (const dialog of [false, true]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a real tab whose title read ${dialog ? "hangs behind an open alert() is named in a refusal, never passed over for a later tab with the same title" : "answers is taken ahead of a later tab with the same title"}`,
		async () => {
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const which = new URL(request.url).pathname === "/one" ? "one" : "two";
					return new Response(`<title>Wanted Report ${which}</title><p>${which}</p>`, {
						headers: { "content-type": "text/html" },
					});
				},
			});
			try {
				// Two sites, so each tab has a renderer of its own and the dialog holds only the first.
				await withBareChromium(
					async browser => {
						const first = await browser.newPage();
						await first.goto(`http://127.0.0.1:${server.port}/one`);
						const second = await browser.newPage();
						await second.goto(`http://localhost:${server.port}/two`);
						const firstId = idOf(first);
						const secondId = idOf(second);
						let held: Dialog | undefined;
						const opened = Promise.withResolvers<void>();
						first.on("dialog", shown => {
							held = shown;
							opened.resolve();
						});
						try {
							if (dialog) {
								await first.evaluate(() => {
									setTimeout(() => alert("held"), 0);
								});
								const shown = await Promise.race([
									opened.promise.then(() => "shown"),
									Bun.sleep(5_000).then(() => "none"),
								]);
								expect(shown, "UNKNOWN: no dialog opened").toBe("shown");
								const direct = await Promise.race([first.title(), Bun.sleep(1_500).then(() => "TITLE-HUNG")]);
								expect(direct, "UNKNOWN: the first tab's title read did not hang under its dialog").toBe(
									"TITLE-HUNG",
								);
								const other = await Promise.race([second.title(), Bun.sleep(1_500).then(() => "TITLE-HUNG")]);
								expect(other, "UNKNOWN: the second tab's title read is held too").toBe("Wanted Report two");
							}
							const order = browser
								.targets()
								.filter(target => String(target.type()) === "page")
								.map(target => (target as Target & { _targetId: string })._targetId);
							expect(order[0], "UNKNOWN: the first tab is not listed first").toBe(firstId);
							const answer = await idOrError(
								pickElectronTarget(browser, { matcher: "Wanted Report", signal: AbortSignal.timeout(25_000) }),
							);
							if (!dialog) {
								expect(answer).toEqual({ id: firstId });
							} else {
								expect(answer, "the second tab is not taken around the first").not.toEqual({ id: secondId });
								const error = errorOf(answer);
								expect(error).toContain("not ready");
								expect(error, "the refusal names the target").toContain('matching "Wanted Report"');
								expect(error, "and the tab").toContain(`- ${firstId} `);
							}
						} finally {
							await held?.dismiss().catch(() => {});
						}
					},
					["--site-per-process"],
				);
			} finally {
				server.stop(true);
			}
		},
		60_000,
	);
}

for (const navigates of [false, true]) {
	test(`a matching tab ${navigates ? "that navigates while its title is read is named in a refusal, never taken by the URL it had" : "whose document stays put while its title is read is taken"}`, async () => {
		const wanted = "http://127.0.0.1/wanted";
		let current = wanted;
		let titleReads = 0;
		const preferred = titledFixture("preferred", wanted, "Wanted");
		const url = vi.spyOn(preferred.page, "url").mockImplementation(() => current);
		const title = vi.spyOn(preferred.page, "title").mockImplementation(async () => {
			titleReads++;
			if (navigates) current = "http://127.0.0.1/unrelated";
			return navigates ? "Unrelated" : "Wanted";
		});
		const alternate = titledFixture("alternate", wanted, "Wanted");
		const browser = { targets: () => [preferred.target, alternate.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher: "/wanted", signal: AbortSignal.timeout(5_000) }),
			);
			// The final check reads the title of the tab taken once more, so the control reads it twice.
			expect(titleReads, "UNKNOWN: the attach did not read the first tab's title").toBeGreaterThanOrEqual(1);
			if (navigates) {
				expect(answer, "a tab whose URL and title came from two documents is not taken").toHaveProperty("error");
				const error = errorOf(answer);
				expect(error, "the refusal names the target").toContain('matching "/wanted"');
				expect(error, "and the tab").toContain("- preferred ");
				expect(error, "and says it navigated").toContain("navigated");
			} else {
				expect(answer).toEqual({ id: "preferred" });
			}
		} finally {
			url.mockRestore();
			title.mockRestore();
		}
	}, 30_000);
}

for (const titleFails of [false, true]) {
	test(`a tab that reaches the target while omp reads its title${titleFails ? ", the title read failing," : ""} is read again and taken, never passed over for a later match`, async () => {
		const wanted = "http://127.0.0.1/report/one";
		let current = "about:blank";
		let titleReads = 0;
		const arriving = titledFixture("arriving", current, "");
		const url = vi.spyOn(arriving.page, "url").mockImplementation(() => current);
		const title = vi.spyOn(arriving.page, "title").mockImplementation(async () => {
			titleReads++;
			if (titleReads > 1) return "Quarterly One";
			// The tab commits the target's document during its first title read.
			current = wanted;
			if (titleFails) throw new Error("Execution context was destroyed, most likely because of a navigation.");
			return "";
		});
		// The target matches the later tab by its title alone, which Chromium's listing does not give these tabs, so
		// the attach reads both tabs, as it reads every tab when the target names none.
		const later = titledFixture("later", "http://127.0.0.1/report/two", "Quarterly Two");
		const browser = { targets: () => [arriving.target, later.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher: "Quarterly", signal: AbortSignal.timeout(5_000) }),
			);
			expect(answer, "the tab that reached the target is taken, not the later match").toEqual({ id: "arriving" });
			// Read on the first look, on the look after it moved, and once more by the final check.
			expect(titleReads, "the tab is read again after it moved").toBe(3);
		} finally {
			url.mockRestore();
			title.mockRestore();
		}
	}, 30_000);
}

for (const navigates of [false, true]) {
	test(`a matching tab ${navigates ? "that navigates after its own reads, while another matching tab is read, is refused" : "that stays put while another matching tab is read is taken"}`, async () => {
		const wanted = "http://127.0.0.1/wanted/one";
		let current = wanted;
		const preferred = titledFixture("preferred", wanted, "One");
		const url = vi.spyOn(preferred.page, "url").mockImplementation(() => current);
		// The other tab matches the target too, so the attach reads it.
		const slow = titledFixture("slow", "http://127.0.0.1/wanted/one-copy", "Other");
		const slowTitle = Promise.withResolvers<string>();
		const slowReading = Promise.withResolvers<"reading">();
		const title = vi.spyOn(slow.page, "title").mockImplementation(() => {
			slowReading.resolve("reading");
			return slowTitle.promise;
		});
		const browser = { targets: () => [preferred.target, slow.target] } as unknown as Browser;
		const picking = idOrError(
			pickElectronTarget(browser, { matcher: "/wanted/one", signal: AbortSignal.timeout(5_000) }),
		);
		try {
			const before = await Promise.race([slowReading.promise, picking, Bun.sleep(3_000).then(() => "watchdog")]);
			expect(before, "UNKNOWN: the attach never read the other tab's title").toBe("reading");
			// One turn of the event loop: the first tab's own reads, title and URL, are done by then.
			await Bun.sleep(0);
			if (navigates) current = "http://127.0.0.1/elsewhere";
			slowTitle.resolve("Other");
			const answer = await picking;
			if (navigates) {
				expect(answer, "a tab that no longer shows what it matched is not taken").toHaveProperty("error");
				const error = errorOf(answer);
				expect(error, "the refusal names the target").toContain('matching "/wanted/one"');
				expect(error, "and the tab").toContain("- preferred ");
				expect(error, "and says it navigated").toContain("navigated");
			} else {
				expect(answer).toEqual({ id: "preferred" });
			}
		} finally {
			slowTitle.resolve("Other");
			await picking;
			url.mockRestore();
			title.mockRestore();
		}
	}, 30_000);
}

for (const change of ["stays put", "navigates", "closes"] as const) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a real matching tab that ${change} while omp reads its title ${change === "stays put" ? "is taken" : "is named in a refusal, never taken by what it showed before"}`,
		async () => {
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const title = new URL(request.url).pathname === "/unrelated" ? "Unrelated" : "Wanted title";
					return new Response(`<title>${title}</title>`, { headers: { "content-type": "text/html" } });
				},
			});
			try {
				await withBareChromium(async browser => {
					const origin = server.url.origin;
					const first = await browser.newPage();
					const second = await browser.newPage();
					await Promise.all([first.goto(`${origin}/wanted`), second.goto(`${origin}/wanted`)]);
					const firstId = idOf(first);
					const order = browser
						.targets()
						.filter(target => String(target.type()) === "page")
						.map(target => (target as Target & { _targetId: string })._targetId);
					expect(order[0], "UNKNOWN: the first tab is not listed first").toBe(firstId);
					const realTitle = first.title.bind(first);
					const reached = Promise.withResolvers<"reading">();
					const release = Promise.withResolvers<void>();
					let titleError = "";
					const held = vi.spyOn(first, "title").mockImplementation(async () => {
						reached.resolve("reading");
						await release.promise;
						try {
							return await realTitle();
						} catch (error) {
							titleError = String(error);
							throw error;
						}
					});
					const picking = idOrError(
						pickElectronTarget(browser, { matcher: "/wanted", signal: AbortSignal.timeout(20_000) }),
					);
					try {
						expect(
							await Promise.race([reached.promise, picking]),
							"UNKNOWN: the attach never read the title",
						).toBe("reading");
						if (change === "navigates") await first.goto(`${origin}/unrelated`);
						if (change === "closes") await first.close();
						release.resolve();
						const answer = await picking;
						if (change === "stays put") {
							expect(answer).toEqual({ id: firstId });
						} else {
							if (change === "closes") {
								expect(titleError, "UNKNOWN: Chromium answered the closed tab's title read").not.toBe("");
							}
							expect(answer, "the tab is not taken by what it showed before").toHaveProperty("error");
							const error = errorOf(answer);
							expect(error, "the refusal names the target").toContain('matching "/wanted"');
							expect(error, "and the tab").toContain(`- ${firstId} `);
						}
					} finally {
						release.resolve();
						await picking;
						held.mockRestore();
					}
				});
			} finally {
				server.stop(true);
			}
		},
		45_000,
	);
}

for (const late of [false, true]) {
	test(`the tab the relay selects is ${late ? "refused when it is read after" : "taken when it is read just before"} the attach deadline`, async () => {
		const url = "http://127.0.0.1/wanted";
		const wanted = titledFixture("wanted", url, "Wanted");
		const relay = relayListing([{ id: "wanted", url, title: "Wanted" }]);
		let clock = Date.now();
		const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
		let attached = 0;
		const attach = vi.spyOn(wanted.target, "page").mockImplementation(async () => {
			attached++;
			clock += late ? 10_001 : 9_999;
			return wanted.page;
		});
		const browser = { targets: () => [wanted.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher: "/wanted", relayJson: relay.url.origin }),
			);
			expect(attached, "UNKNOWN: the selected tab was never read").toBe(1);
			if (late) {
				expect(answer, "a tab read past the 10 s attach deadline is not borrowed").toHaveProperty("error");
				const error = errorOf(answer);
				expect(error).toContain("attach deadline");
				expect(error, "the refusal names the target").toContain('"/wanted"');
				expect(error, "and the tab").toContain("- wanted ");
			} else {
				expect(answer).toEqual({ id: "wanted" });
			}
		} finally {
			now.mockRestore();
			attach.mockRestore();
			relay.stop(true);
		}
	}, 30_000);
}

for (const frame of ["ready at once", "ready only after the deadline", "never ready"] as const) {
	const taken = frame === "ready at once";
	test(`the tab the relay selects 100 ms before the attach deadline, its frame ${frame}, is ${taken ? "taken" : "refused by the deadline, naming the target and the tab"}`, async () => {
		const url = "http://127.0.0.1/wanted";
		const wanted = titledFixture("wanted", url, "");
		const relay = relayListing([{ id: "wanted", url, title: "" }]);
		const realNow = Date.now.bind(Date);
		let offset = 0;
		let delivered = 0;
		let attachStart = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const frameAfterMs = taken ? 0 : frame === "never ready" ? Number.POSITIVE_INFINITY : 400;
		const pageUrl = vi.spyOn(wanted.page, "url").mockImplementation(() => {
			if (delivered === 0 || performance.now() - delivered < frameAfterMs) {
				throw new Error("Requesting main frame too early!");
			}
			return url;
		});
		const browser = {
			targets: () => [],
			waitForTarget: async () => {
				// The attach set its 10 s deadline as it started; the target comes 100 ms before it.
				offset = attachStart + 9_900 - realNow();
				delivered = performance.now();
				return wanted.target;
			},
		} as unknown as Browser;
		try {
			attachStart = realNow();
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: "/wanted",
					relayJson: relay.url.origin,
					signal: AbortSignal.timeout(20_000),
				}),
			);
			const pastDeadline = performance.now() - delivered - 100;
			expect(delivered, "UNKNOWN: the relay path never waited for its selected target").toBeGreaterThan(0);
			if (taken) {
				expect(answer).toEqual({ id: "wanted" });
			} else {
				expect(answer, "no page is taken after the attach deadline").toHaveProperty("error");
				expect(pastDeadline, "the refusal comes by the attach deadline").toBeLessThan(1_000);
				const error = errorOf(answer);
				expect(error).toContain("not ready");
				expect(error, "the refusal names the target").toContain('for "/wanted"');
				expect(error, "and the tab").toContain("- wanted ");
			}
		} finally {
			now.mockRestore();
			pageUrl.mockRestore();
			relay.stop(true);
		}
	}, 30_000);
}

test("the tab the relay selects but the browser never shows is refused, naming the target and the tab", async () => {
	await loadPuppeteer();
	const url = "http://127.0.0.1/wanted";
	const relay = relayListing([{ id: "wanted", url, title: "Wanted" }]);
	let waited = false;
	const browser = {
		targets: () => [],
		waitForTarget: async () => {
			waited = true;
			throw puppeteerTimeoutError("Waiting for target failed: timeout exceeded");
		},
	} as unknown as Browser;
	try {
		const answer = await idOrError(pickElectronTarget(browser, { matcher: "/wanted", relayJson: relay.url.origin }));
		expect(waited, "UNKNOWN: the relay path never waited for its selected target").toBe(true);
		const error = errorOf(answer);
		expect(error).toContain("did not become available");
		expect(error, "the refusal names the target").toContain('for "/wanted"');
		expect(error, "and the tab").toContain("- wanted ");
	} finally {
		relay.stop(true);
	}
}, 30_000);

for (const tied of [false, true]) {
	test(`an attach ${tied ? "that two readable tabs match equally takes the first and names both" : "that one tab matches reports no tie"}`, async () => {
		const one = titledFixture("one", "http://127.0.0.1/wanted", "Same");
		const two = titledFixture("two", tied ? "http://127.0.0.1/wanted" : "http://127.0.0.1/other", "Same");
		const notes: string[] = [];
		const browser = { targets: () => [one.target, two.target] } as unknown as Browser;
		const answer = await idOrError(
			pickElectronTarget(browser, {
				matcher: "/wanted",
				onNote: note => notes.push(note),
				signal: AbortSignal.timeout(5_000),
			}),
		);
		expect(answer).toEqual({ id: "one" });
		if (tied) {
			expect(notes, "the result says two tabs matched").toHaveLength(1);
			expect(notes[0]).toContain("matched 2 tabs");
			expect(notes[0], "and names the tab taken").toContain("- one ");
			expect(notes[0], "and the other").toContain("- two ");
		} else {
			expect(notes).toEqual([]);
		}
	}, 30_000);
}

for (const tied of [false, true]) {
	test(`the relay's metadata ${tied ? "that two tabs match equally takes the first and names both" : "that one tab matches reports no tie"}`, async () => {
		const one = titledFixture("one", "http://127.0.0.1/wanted", "Same");
		const two = titledFixture("two", tied ? "http://127.0.0.1/wanted" : "http://127.0.0.1/other", "Same");
		const relay = relayListing([
			{ id: "one", url: "http://127.0.0.1/wanted", title: "Same" },
			{ id: "two", url: tied ? "http://127.0.0.1/wanted" : "http://127.0.0.1/other", title: "Same" },
		]);
		const notes: string[] = [];
		const browser = { targets: () => [one.target, two.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: "/wanted",
					relayJson: relay.url.origin,
					onNote: note => notes.push(note),
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(answer).toEqual({ id: "one" });
			if (tied) {
				expect(notes, "the result says two tabs matched").toHaveLength(1);
				expect(notes[0]).toContain("matched 2 tabs");
				expect(notes[0], "and names the tab taken").toContain("- one ");
				expect(notes[0], "and the other").toContain("- two ");
			} else {
				expect(notes).toEqual([]);
			}
		} finally {
			relay.stop(true);
		}
	}, 30_000);
}

for (const tabs of [1, 2]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a connected open ${tabs === 2 ? "that two tabs match equally names both in its result" : "that one tab matches reports no tie in its result"}`,
		async () => {
			await withConnectedChromium(async rig => {
				rig.release();
				const ids: string[] = [];
				for (let opened = 0; opened < tabs; opened++) {
					const created = await fetch(`${rig.cdpUrl}/json/new?${encodeURIComponent(rig.start)}`, {
						method: "PUT",
						signal: AbortSignal.timeout(5_000),
					});
					expect(created.status).toBe(200);
					ids.push(((await created.json()) as { id: string }).id);
				}
				const committed = async () => (await rig.browser.pages()).filter(page => page.url() === rig.start).length;
				const until = Date.now() + 5_000;
				while ((await committed()) < tabs && Date.now() < until) await Bun.sleep(50);
				expect(await committed(), "UNKNOWN: the tabs did not commit the start page").toBe(tabs);
				const outcome = await rig.open(15);
				expect("error" in outcome ? String(outcome.error) : undefined).toBeUndefined();
				const text = JSON.stringify("result" in outcome ? outcome.result : null);
				if (tabs === 2) {
					expect(text, "the result says two tabs matched").toContain("matched 2 tabs");
					for (const id of ids) expect(text, "and names each").toContain(id);
				} else {
					expect(text).not.toContain("tabs equally");
				}
			});
		},
		45_000,
	);
}

for (const held of [false, true]) {
	test(`the first listing of a browser's pages ${held ? "that never answers ends by the attach deadline, naming the target" : "that answers is used"}`, async () => {
		const wanted = titledFixture("wanted", "http://127.0.0.1/wanted", "Wanted");
		const listing = Promise.withResolvers<Page[]>();
		const realNow = Date.now.bind(Date);
		let offset = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		let listed = false;
		const browser = {
			// The browser lists no tab yet, 500 ms before the attach deadline.
			targets: () => {
				offset = 9_500;
				return [];
			},
			pages: () => {
				listed = true;
				if (!held) listing.resolve([wanted.page]);
				return listing.promise;
			},
		} as unknown as Browser;
		const began = performance.now();
		const picking = idOrError(
			pickElectronTarget(browser, { matcher: "/wanted", signal: AbortSignal.timeout(5_000) }),
		);
		try {
			const answer = await Promise.race([picking, Bun.sleep(2_000).then(() => "still listing" as const)]);
			const elapsed = performance.now() - began;
			expect(listed, "UNKNOWN: the attach never listed the browser's pages").toBe(true);
			if (held) {
				expect(answer, "a listing that never answers does not hold the attach").not.toBe("still listing");
				const error = errorOf(answer);
				expect(error, "the refusal names the target").toContain('"/wanted"');
				expect(error).toContain("within 10s");
				expect(elapsed).toBeLessThan(1_500);
			} else {
				expect(answer).toEqual({ id: "wanted" });
			}
		} finally {
			listing.resolve([wanted.page]);
			await picking;
			now.mockRestore();
		}
	}, 30_000);
}

for (const lateStart of [false, true]) {
	test(`the wait for a browser's first tab ${lateStart ? "that starts 500 ms before the attach deadline gets only those 500 ms" : "that starts at once gets the whole deadline"}`, async () => {
		await loadPuppeteer();
		const realNow = Date.now.bind(Date);
		let offset = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		let given = -1;
		const browser = {
			targets: () => [],
			pages: async () => {
				if (lateStart) offset = 9_500;
				return [];
			},
			waitForTarget: async (_predicate: unknown, options?: { timeout?: number }) => {
				given = options?.timeout ?? 0;
				throw puppeteerTimeoutError("Waiting for target failed: timeout exceeded");
			},
		} as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher: "/wanted", signal: AbortSignal.timeout(5_000) }),
			);
			expect(given, "UNKNOWN: the attach never waited for a first tab").toBeGreaterThan(0);
			expect(answer).toHaveProperty("error");
			if (lateStart) {
				expect(given, "the wait ends by the attach deadline").toBeLessThanOrEqual(500);
			} else {
				expect(given).toBeGreaterThan(9_000);
			}
		} finally {
			now.mockRestore();
		}
	}, 30_000);
}

for (const closedFirst of [true, false]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a DevTools connection closed ${closedFirst ? "before the attach starts" : "once the attach has started"} is reported at once`,
		async () => {
			await withBareChromium(async browser => {
				expect(await browser.pages(), "UNKNOWN: Chromium started with a page").toHaveLength(0);
				if (closedFirst) await browser.disconnect();
				const began = performance.now();
				const picking = settled(
					pickElectronTarget(browser, { matcher: "/wanted", signal: AbortSignal.timeout(2_000) }),
				);
				if (!closedFirst) await browser.disconnect();
				const result = await picking;
				const elapsed = performance.now() - began;
				const error = "error" in result ? result.error : "";
				expect(error).toMatch(/closed its DevTools connection.*"\/wanted"/);
				expect(elapsed, error).toBeLessThan(1_000);
			});
		},
		25_000,
	);
}

for (const change of ["stays", "changes", "fails"] as const) {
	const what = {
		stays: "keeps its title while another tab is read is taken, its title read once more",
		changes:
			"changes its title at the same URL while another tab is read is named in a refusal, never taken by the title it had",
		fails: "cannot have its title read once more is named in a refusal",
	}[change];
	test(`a tab matched by its title that ${what}`, async () => {
		let current = "Wanted Report one";
		let reads = 0;
		const preferred = titledFixture("preferred", "http://127.0.0.1/doc/1", current);
		const title = vi.spyOn(preferred.page, "title").mockImplementation(async () => {
			reads++;
			if (current === "") throw new Error("Execution context was destroyed, most likely because of a navigation.");
			return current;
		});
		const slow = titledFixture("slow", "http://127.0.0.1/other", "Other");
		const slowTitle = Promise.withResolvers<string>();
		const slowReading = Promise.withResolvers<"reading">();
		const held = vi.spyOn(slow.page, "title").mockImplementation(() => {
			slowReading.resolve("reading");
			return slowTitle.promise;
		});
		const browser = { targets: () => [preferred.target, slow.target] } as unknown as Browser;
		const picking = idOrError(
			pickElectronTarget(browser, { matcher: "Wanted Report", signal: AbortSignal.timeout(5_000) }),
		);
		try {
			const before = await Promise.race([slowReading.promise, picking, Bun.sleep(3_000).then(() => "watchdog")]);
			expect(before, "UNKNOWN: the attach never read the other tab's title").toBe("reading");
			// One turn of the event loop: the first tab's own reads are done by then.
			await Bun.sleep(0);
			const readsBeforeChange = reads;
			if (change === "changes") current = "Inbox";
			if (change === "fails") current = "";
			slowTitle.resolve("Other");
			const answer = await picking;
			expect(readsBeforeChange, "UNKNOWN: the first tab's title was not read once before the change").toBe(1);
			if (change === "stays") {
				expect(answer).toEqual({ id: "preferred" });
				expect(reads, "the title of the tab taken is read once more").toBe(2);
				return;
			}
			expect(answer, "a tab that no longer shows the title it matched with is not taken").toHaveProperty("error");
			const error = errorOf(answer);
			expect(error, "the refusal names the target").toContain('matching "Wanted Report"');
			expect(error, "and the tab").toContain("- preferred ");
			if (change === "changes") {
				expect(error, "with the title it shows now").toContain("- preferred  Inbox  ");
				expect(error, "and why").toContain("its title changed");
			} else {
				expect(error, "and why").toContain("could not read its title again");
			}
		} finally {
			slowTitle.resolve("Other");
			await picking;
			title.mockRestore();
			held.mockRestore();
		}
	}, 30_000);
}

for (const edited of [false, true]) {
	test(`a tie ${edited ? "whose first tab's title changes but still holds the target names that tab with the title read last" : "names the first tab with the title omp read"}`, async () => {
		const one = titledFixture("one", "http://127.0.0.1/doc/1", "Wanted Report one");
		const two = titledFixture("two", "http://127.0.0.1/doc/2", "Wanted Report two");
		let reads = 0;
		const title = vi.spyOn(one.page, "title").mockImplementation(async () => {
			reads++;
			return edited && reads > 1 ? "Wanted Report one (edited)" : "Wanted Report one";
		});
		const notes: string[] = [];
		const browser = { targets: () => [one.target, two.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: "Wanted Report",
					onNote: note => notes.push(note),
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(answer).toEqual({ id: "one" });
			expect(reads, "UNKNOWN: the first tab's title was not read once more").toBe(2);
			expect(notes, "the result says two tabs matched").toHaveLength(1);
			const shown = edited ? "Wanted Report one (edited)" : "Wanted Report one";
			expect(notes[0], "the tab taken is named with the title it showed last").toContain(`- one  ${shown}  `);
			expect(notes[0], "and the other").toContain("- two  Wanted Report two  ");
		} finally {
			title.mockRestore();
		}
	}, 30_000);
}

for (const [by, moved] of [
	["URL", false],
	["URL", true],
	["title", false],
	["title", true],
] as const) {
	test(`the tab the relay selects by its ${by} ${moved ? `whose ${by} no longer holds the target once omp attached is named in a refusal` : "that still shows it is taken"}`, async () => {
		const matcher = by === "URL" ? "/wanted" : "Wanted Report";
		const listed = { id: "wanted", url: "http://127.0.0.1/wanted", title: "Wanted Report" };
		const shownUrl = moved && by === "URL" ? "http://127.0.0.1/unrelated" : listed.url;
		const shownTitle = moved && by === "title" ? "Inbox" : listed.title;
		const tab = titledFixture("wanted", shownUrl, shownTitle);
		const relay = relayListing([listed]);
		const browser = { targets: () => [tab.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher, relayJson: relay.url.origin, signal: AbortSignal.timeout(5_000) }),
			);
			if (!moved) {
				expect(answer).toEqual({ id: "wanted" });
				return;
			}
			expect(answer, "a tab that no longer shows what /json listed it by is not taken").toHaveProperty("error");
			const error = errorOf(answer);
			expect(error, "the refusal names the target").toContain(JSON.stringify(matcher));
			expect(error, "and the tab").toContain("- wanted ");
			expect(error, "with what it shows now").toContain(by === "URL" ? "/unrelated" : "- wanted  Inbox  ");
			expect(error, "and what /json listed it as").toContain(
				'listed it as "Wanted Report" at http://127.0.0.1/wanted',
			);
		} finally {
			relay.stop(true);
		}
	}, 30_000);
}

const CHANGE_AT_MS = 700;
const BUSY_MS = 2_500;

function html(title: string, body: string): Response {
	return new Response(`<title>${title}</title><p>${body}</p>`, {
		headers: { "content-type": "text/html", "cache-control": "no-store" },
	});
}

function pageOrder(browser: Browser): string[] {
	return browser
		.targets()
		.filter(target => String(target.type()) === "page")
		.map(target => (target as Target & { _targetId: string })._targetId);
}

for (const change of ["none", "url", "title", "reload"] as const) {
	const what = {
		none: "stays put: it is taken",
		url: "moves to another URL (pushState): it is not taken",
		title: "changes its title at the same URL: it is not taken by the title it had",
		reload: "reloads into another document at the same URL: it is not taken by the title it had",
	}[change];
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a real tab matched by its title that, while another matching tab is still read, ${what}`,
		async () => {
			let expired = false;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const { pathname } = new URL(request.url);
					if (pathname === "/one") return html(expired ? "Session expired" : "Wanted Report one", "one");
					// The other tab matches the target too, so the attach reads it.
					return html("Wanted Report two", "two");
				},
			});
			try {
				await withBareChromium(
					async browser => {
						const first = await browser.newPage();
						await first.goto(`http://127.0.0.1:${server.port}/one`);
						const second = await browser.newPage();
						await second.goto(`http://localhost:${server.port}/two`);
						const firstId = idOf(first);
						const secondId = idOf(second);
						expect(pageOrder(browser), "UNKNOWN: the two tabs are not listed first, second").toEqual([
							firstId,
							secondId,
						]);
						let began = 0;
						let firstTitleAt = -1;
						let firstTitle = "";
						let secondTitleAt = -1;
						const realFirstTitle = first.title.bind(first);
						const realSecondTitle = second.title.bind(second);
						const firstSpy = vi.spyOn(first, "title").mockImplementation(async () => {
							const value = await realFirstTitle();
							if (firstTitleAt < 0) {
								firstTitleAt = performance.now() - began;
								firstTitle = value;
							}
							return value;
						});
						const secondSpy = vi.spyOn(second, "title").mockImplementation(async () => {
							const value = await realSecondTitle();
							if (secondTitleAt < 0) secondTitleAt = performance.now() - began;
							return value;
						});
						const notes: string[] = [];
						try {
							// The second tab's renderer is busy for BUSY_MS, so its title read answers only after the first
							// tab's change at CHANGE_AT_MS; the first tab's own reads are done long before that change.
							await second.evaluate(busy => {
								setTimeout(() => {
									const end = Date.now() + busy;
									while (Date.now() < end) {}
								}, 0);
							}, BUSY_MS);
							if (change === "reload") expired = true;
							await first.evaluate(
								(kind, at) => {
									// The page's own globals; the test's TypeScript has no DOM types.
									const view = globalThis as unknown as {
										history: { pushState(state: null, unused: string, url: string): void };
										document: { title: string };
										location: { reload(): void };
									};
									setTimeout(() => {
										if (kind === "url") view.history.pushState(null, "", "/elsewhere");
										else if (kind === "title") view.document.title = "Inbox";
										else if (kind === "reload") view.location.reload();
									}, at);
								},
								change,
								CHANGE_AT_MS,
							);
							began = performance.now();
							const answer = await idOrError(
								pickElectronTarget(browser, {
									matcher: "Wanted Report",
									onNote: note => notes.push(note),
									signal: AbortSignal.timeout(20_000),
								}),
							);
							// Let a reload commit before reading what the first tab shows now.
							const settleUntil = Date.now() + 5_000;
							let nowTitle = "";
							while (Date.now() < settleUntil) {
								nowTitle = await realFirstTitle().catch(() => "");
								if (change !== "reload" || nowTitle === "Session expired") break;
								await Bun.sleep(100);
							}
							const nowUrl = first.url();
							expect(firstTitle, "UNKNOWN: the attach did not read the first tab's title as matched").toBe(
								"Wanted Report one",
							);
							expect(firstTitleAt, "UNKNOWN: the first tab's title was read after its change").toBeLessThan(
								CHANGE_AT_MS - 100,
							);
							expect(secondTitleAt, "UNKNOWN: the other tab's read ended before the change").toBeGreaterThan(
								CHANGE_AT_MS + 300,
							);
							if (change === "url") expect(nowUrl, "UNKNOWN: the tab did not move").toEndWith("/elsewhere");
							if (change === "title") {
								expect(nowTitle, "UNKNOWN: the title did not change").toBe("Inbox");
								expect(nowUrl, "UNKNOWN: the URL changed").toEndWith("/one");
							}
							if (change === "reload") {
								expect(nowTitle, "UNKNOWN: the reload did not bring the other document").toBe(
									"Session expired",
								);
								expect(nowUrl, "UNKNOWN: the URL changed").toEndWith("/one");
							}
							if (change === "none") {
								expect(answer).toEqual({ id: firstId });
							} else {
								expect(
									answer,
									"the attach does not take a tab that no longer shows what it matched, with nobody told",
								).not.toEqual({ id: firstId });
								expect(errorOf(answer), "the refusal names the tab").toContain(`- ${firstId} `);
							}
						} finally {
							firstSpy.mockRestore();
							secondSpy.mockRestore();
						}
					},
					["--site-per-process"],
				);
			} finally {
				server.stop(true);
			}
		},
		60_000,
	);
}

for (const navigated of [false, true]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`the real tab the relay selects ${navigated ? "that navigates away after /json listed it is not taken by what /json showed" : "that stays put is taken"}`,
		async () => {
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const { pathname } = new URL(request.url);
					if (pathname === "/wanted") return html("Wanted", "wanted");
					if (pathname === "/unrelated") return html("Unrelated", "unrelated");
					return html("Other", "other");
				},
			});
			try {
				await withBareChromium(async (browser, cdpUrl) => {
					const origin = server.url.origin;
					const tab = await browser.newPage();
					await tab.goto(`${origin}/wanted`);
					const other = await browser.newPage();
					await other.goto(`${origin}/other`);
					const tabId = idOf(tab);
					let fetched = 0;
					let listed: Array<{ id: string; url: string; type: string }> = [];
					// The relay's /json, answered from Chromium's own listing. In the navigated row the tab leaves
					// /wanted after Chromium listed it and before omp reads the listing.
					const relay = Bun.serve({
						hostname: "127.0.0.1",
						port: 0,
						async fetch(request) {
							if (new URL(request.url).pathname !== "/json") return new Response(null, { status: 404 });
							fetched++;
							const entries = (await (await fetch(`${cdpUrl}/json/list`)).json()) as typeof listed;
							if (navigated && fetched === 1) await tab.goto(`${origin}/unrelated`);
							listed = entries;
							return Response.json(entries);
						},
					});
					try {
						const answer = await idOrError(
							pickElectronTarget(browser, {
								matcher: "/wanted",
								relayJson: relay.url.origin,
								signal: AbortSignal.timeout(20_000),
							}),
						);
						const shown = listed.find(entry => entry.id === tabId);
						expect(fetched, "UNKNOWN: omp never read the relay's /json").toBeGreaterThan(0);
						expect(shown?.url, "UNKNOWN: the listing omp read did not show the tab at /wanted").toEndWith(
							"/wanted",
						);
						if (!navigated) {
							expect(answer).toEqual({ id: tabId });
							return;
						}
						expect(tab.url(), "UNKNOWN: the tab did not navigate").toEndWith("/unrelated");
						expect(answer, "a tab that no longer shows /wanted is not taken by what /json showed").not.toEqual({
							id: tabId,
						});
						const error = errorOf(answer);
						expect(error, "the refusal names the target").toContain('"/wanted"');
						expect(error, "and the tab").toContain(`- ${tabId} `);
					} finally {
						relay.stop(true);
					}
				});
			} finally {
				server.stop(true);
			}
		},
		60_000,
	);
}

for (const hangs of [false, true]) {
	test(`an attach without a target whose only tab's title read ${hangs ? "never answers is named in a refusal within the 8 s title budget" : "answers takes the tab"}`, async () => {
		const only = titledFixture("only", "http://127.0.0.1/a", "A");
		const title = vi.spyOn(only.page, "title");
		if (hangs) title.mockImplementation(() => new Promise<string>(() => {}));
		const browser = { targets: () => [only.target] } as unknown as Browser;
		const began = performance.now();
		try {
			const answer = await idOrError(pickElectronTarget(browser, { signal: AbortSignal.timeout(12_000) }));
			const elapsed = performance.now() - began;
			expect(title, "UNKNOWN: the attach never read the title").toHaveBeenCalled();
			if (!hangs) {
				expect(answer).toEqual({ id: "only" });
				return;
			}
			const error = errorOf(answer);
			expect(error, "the refusal names the tab").toContain("- only ");
			expect(error, "and why").toContain("did not answer");
			expect(elapsed, "within the 8 s title budget").toBeLessThan(9_000);
		} finally {
			title.mockRestore();
		}
	}, 30_000);
}

for (const empty of [false, true]) {
	test(`the wait for a first tab ${empty ? "that sees none by the deadline names the target" : "that sees one takes it"}`, async () => {
		await loadPuppeteer();
		const matcher = "/requested-first-tab";
		const tab = titledFixture("first-page", `http://127.0.0.1${matcher}`, "Requested page");
		let discovered = false;
		let waits = 0;
		const browser = {
			pages: async () => [],
			targets: () => (discovered ? [tab.target] : []),
			waitForTarget: async (accept: (candidate: Target) => boolean) => {
				waits++;
				if (empty) throw puppeteerTimeoutError("controlled first-target timeout");
				expect(accept(tab.target)).toBe(true);
				discovered = true;
				return tab.target;
			},
		} as unknown as Browser;
		const answer = await idOrError(pickElectronTarget(browser, { matcher, signal: AbortSignal.timeout(5_000) }));
		expect(waits, "UNKNOWN: the attach did not wait for a page target").toBe(1);
		if (!empty) {
			expect(answer).toEqual({ id: "first-page" });
			return;
		}
		const error = errorOf(answer);
		expect(error, "the refusal names the target").toContain(JSON.stringify(matcher));
		expect(error, "and says the browser listed no tab to name").toContain("listed no tab");
	}, 30_000);
}

for (const discarded of [false, true]) {
	test(`the relay's only match ${discarded ? "that Chrome discarded is refused, naming the tab" : "that is live is taken"}`, async () => {
		const matcher = "/original-document";
		const url = `http://127.0.0.1${matcher}`;
		const tab = titledFixture("discard-check-31", url, "Draft proposal");
		const relay = relayListing([
			{ id: "discard-check-31", url, title: "Draft proposal", discarded: String(discarded) },
		]);
		const browser = { targets: () => [tab.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher, relayJson: relay.url.origin, signal: AbortSignal.timeout(5_000) }),
			);
			if (!discarded) {
				expect(answer).toEqual({ id: "discard-check-31" });
				return;
			}
			const error = errorOf(answer);
			expect(error).toContain("discarded");
			expect(error, "the refusal names the target").toContain(JSON.stringify(matcher));
			expect(error, "and the tab, by id, title and URL").toContain(`- discard-check-31  Draft proposal  ${url}`);
		} finally {
			relay.stop(true);
		}
	}, 30_000);
}

for (const ready of [true, false]) {
	test(`the tab the relay selects with 10 ms left ${ready ? "whose frame is ready is taken" : "whose frame is not ready is refused within those 10 ms"}`, async () => {
		const matcher = "/closing-budget";
		const url = `http://127.0.0.1${matcher}`;
		const relay = relayListing([{ id: "relay-frame-432", url, title: "Frame" }]);
		const realNow = Date.now.bind(Date);
		let offset = 0;
		let delivered = -1;
		let frameReads = 0;
		let attachStart = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const page = {
			url: () => {
				frameReads++;
				if (!ready) throw new Error("Requesting main frame too early!");
				return url;
			},
		} as unknown as Page;
		const target = { _targetId: "relay-frame-432", page: async () => page } as unknown as Target;
		const browser = {
			targets: () => [],
			waitForTarget: async (accept: (candidate: Target) => boolean) => {
				expect(accept(target)).toBe(true);
				// The attach set its 10 s deadline as it started; the target comes 10 ms before it.
				offset = attachStart + 9_990 - realNow();
				delivered = performance.now();
				return target;
			},
		} as unknown as Browser;
		try {
			attachStart = realNow();
			const result = await settled(
				pickElectronTarget(browser, { matcher, relayJson: relay.url.origin, signal: AbortSignal.timeout(12_000) }),
			);
			const elapsed = performance.now() - delivered;
			expect(delivered, "UNKNOWN: the relay did not wait for the selected tab").toBeGreaterThan(-1);
			expect(frameReads, "UNKNOWN: no frame was read").toBeGreaterThan(0);
			if (ready) {
				expect("page" in result && result.page).toBe(page);
				return;
			}
			const error = "error" in result ? result.error : "";
			expect(elapsed, `the refusal comes within the 10 ms left: ${error}`).toBeLessThan(60);
			expect(error, "the refusal names the target").toContain(JSON.stringify(matcher));
			expect(error, "and the tab").toContain("- relay-frame-432 ");
		} finally {
			now.mockRestore();
			relay.stop(true);
		}
	}, 30_000);
}

for (const moves of [false, true]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`the real tab the relay selects by its title ${moves ? "that navigates while its title read answers from the old document is named in a refusal with both titles" : "whose title read answers from the document it shows is taken"}`,
		async () => {
			let listing: object[] = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const { pathname } = new URL(request.url);
					if (pathname === "/json") return Response.json(listing);
					return html(pathname === "/quarter" ? "Quarterly Revenue" : "Signed out", pathname);
				},
			});
			try {
				await withBareChromium(async browser => {
					const tab = await browser.newPage();
					const start = `${server.url.origin}/quarter`;
					await tab.goto(start);
					const tabId = idOf(tab);
					const actualTitle = tab.title.bind(tab);
					expect(await actualTitle(), "UNKNOWN: the tab does not show the title /json lists").toBe(
						"Quarterly Revenue",
					);
					listing = [{ id: tabId, url: start, title: "Quarterly Revenue", type: "page" }];
					// The title read answers with the title of the document the tab showed when the read began, and
					// the tab has navigated by the time that answer arrives.
					let reply: string | undefined;
					const title = vi.spyOn(tab, "title").mockImplementationOnce(async () => {
						reply = await actualTitle();
						if (moves) await tab.goto(`${server.url.origin}/login`);
						return reply;
					});
					try {
						const answer = await idOrError(
							pickElectronTarget(browser, {
								matcher: "Quarterly",
								relayJson: server.url.origin,
								signal: AbortSignal.timeout(15_000),
							}),
						);
						expect(title, "UNKNOWN: the attach never read the tab's title").toHaveBeenCalled();
						if (!moves) {
							expect(answer).toEqual({ id: tabId });
							return;
						}
						expect(reply, "UNKNOWN: the title read did not answer with the old document's title").toBe(
							"Quarterly Revenue",
						);
						expect(tab.url(), "UNKNOWN: the tab did not navigate").toEndWith("/login");
						expect(answer, "a tab that left the listed document is not taken by its old title").not.toEqual({
							id: tabId,
						});
						const error = errorOf(answer);
						expect(error, "the refusal names the target").toContain('"Quarterly"');
						expect(error, "and the title /json listed").toContain('listed it as "Quarterly Revenue"');
						expect(error, "and the tab with the title it shows now").toContain(`- ${tabId}  Signed out  `);
					} finally {
						title.mockRestore();
					}
				});
			} finally {
				server.stop(true);
			}
		},
		60_000,
	);
}

for (const behavior of ["answers", "hangs"] as const) {
	for (const where of ["/plain", "/devtools-guide"] as const) {
		const taken = behavior === "answers";
		test(`an attach without a target whose only tab, at ${where}, has a title read that ${taken ? "answers takes the tab" : "never answers names it in a refusal, the skip filter's last tab included"}`, async () => {
			const only = titledFixture("only-tab", `http://127.0.0.1${where}`, "Field guide");
			const title = vi.spyOn(only.page, "title");
			if (!taken) title.mockImplementation(() => new Promise<string>(() => {}));
			const browser = { targets: () => [only.target] } as unknown as Browser;
			const began = performance.now();
			try {
				const answer = await idOrError(pickElectronTarget(browser, { signal: AbortSignal.timeout(9_500) }));
				const elapsed = Math.round(performance.now() - began);
				expect(title, "UNKNOWN: the attach never read the title").toHaveBeenCalled();
				if (taken) {
					expect(answer).toEqual({ id: "only-tab" });
					return;
				}
				const error = errorOf(answer);
				expect(error, `a tab whose title read hung is never taken (answer after ${elapsed} ms)`).toContain(
					"- only-tab ",
				);
				expect(error, "and why").toContain("did not answer");
				expect(elapsed, "within the 8 s title budget").toBeLessThan(9_000);
			} finally {
				title.mockRestore();
			}
		}, 30_000);
	}
}

for (const hangs of [false, true]) {
	test(`an attach without a target ${hangs ? "takes the usable tab at once, never reading the title of a tab the skip filter drops by its URL" : "takes the usable tab beside a tab the skip filter drops by its URL"}`, async () => {
		const skipped = titledFixture("skipped-tab", "devtools://devtools/bundled/devtools_app.html", "DevTools");
		const usable = titledFixture("usable-tab", "http://127.0.0.1/plain", "Plain");
		const skippedTitle = vi.spyOn(skipped.page, "title");
		if (hangs) skippedTitle.mockImplementation(() => new Promise<string>(() => {}));
		const browser = { targets: () => [skipped.target, usable.target] } as unknown as Browser;
		const began = performance.now();
		try {
			const answer = await idOrError(pickElectronTarget(browser, { signal: AbortSignal.timeout(12_000) }));
			const elapsed = Math.round(performance.now() - began);
			expect(answer).toEqual({ id: "usable-tab" });
			if (!hangs) return;
			expect(skippedTitle, "the skip filter applies by URL before any title read").not.toHaveBeenCalled();
			expect(elapsed, "so a hung read there holds up nothing").toBeLessThan(2_000);
		} finally {
			skippedTitle.mockRestore();
		}
	}, 30_000);
}

for (const disconnects of [false, true]) {
	test(`the tab the relay selects ${disconnects ? "is named when the browser closes its DevTools connection while omp attaches to it" : "is taken while the DevTools connection stays open"}`, async () => {
		const url = "http://localhost/forecast";
		const relay = relayListing([{ id: "relay-forecast-7", url, title: "Forecast" }]);
		const events = new EventEmitter();
		let began = false;
		const page = { target: () => target, url: () => url, title: async () => "Forecast" } as unknown as Page;
		const target = {
			_targetId: "relay-forecast-7",
			type: () => "page",
			url: () => url,
			page: async () => {
				began = true;
				if (!disconnects) return page;
				events.emit("disconnected");
				return await new Promise<Page>(() => {});
			},
		} as unknown as Target;
		const browser = Object.assign(events, { targets: () => [target] }) as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: "/forecast",
					relayJson: relay.url.origin,
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(began, "UNKNOWN: omp never began to attach to the tab").toBe(true);
			if (!disconnects) {
				expect(answer).toEqual({ id: "relay-forecast-7" });
				return;
			}
			const error = errorOf(answer);
			expect(error).toContain("closed its DevTools connection");
			expect(error, "the report names the target").toContain('"/forecast"');
			expect(error, "and the tab /json listed").toContain(`- relay-forecast-7  Forecast  ${url}`);
		} finally {
			relay.stop(true);
		}
	}, 30_000);
}

for (const hangs of [false, true]) {
	test(`an attach without a target whose only tab's title read ${hangs ? "never answers ends by the open's deadline, 1.5 s away" : "answers takes the tab before the open's deadline"}`, async () => {
		const only = titledFixture("open-deadline-tab", "http://127.0.0.1/desk", "Desk");
		const title = vi.spyOn(only.page, "title");
		if (hangs) title.mockImplementation(() => new Promise<string>(() => {}));
		const browser = { targets: () => [only.target] } as unknown as Browser;
		const began = performance.now();
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { deadline: Date.now() + 1_500, signal: AbortSignal.timeout(12_000) }),
			);
			const elapsed = Math.round(performance.now() - began);
			expect(title, "UNKNOWN: the attach never read the title").toHaveBeenCalled();
			if (!hangs) {
				expect(answer).toEqual({ id: "open-deadline-tab" });
				return;
			}
			expect(elapsed, "the 8 s title budget is cut to what is left before the open's deadline").toBeLessThan(3_000);
			expect(errorOf(answer), "and the tab is named").toContain("- open-deadline-tab ");
		} finally {
			title.mockRestore();
		}
	}, 30_000);
}

const pending = <T>() => new Promise<T>(() => {});

/** A tab at `127.0.0.1<pathname>` whose page reads its title with `title`. */
function readFixture(id: string, pathname: string, title: () => Promise<string>) {
	const url = `http://127.0.0.1${pathname}`;
	const target = { _targetId: id, type: () => "page", url: () => url, page: async () => page } as unknown as Target;
	const page = { target: () => target, url: () => url, title } as unknown as Page;
	return { page, target, url };
}

// Review OA (Sol, finding 1): the tabs the browser listed are known before omp reads their titles.
for (const disconnects of [false, true]) {
	test(`an enumerated tab is ${disconnects ? "named when the connection closes during its first title read" : "adopted after its first title read answers"}`, async () => {
		const browser = new EventEmitter();
		let titleReads = 0;
		const tab = readFixture("oa-enumerated", "/forecast", async () => {
			titleReads++;
			if (disconnects) {
				browser.emit("disconnected");
				return pending<string>();
			}
			return "Forecast";
		});
		const cdp = Object.assign(browser, { connected: true, targets: () => [tab.target] }) as unknown as Browser;
		const result = await settled(
			pickElectronTarget(cdp, { matcher: "/forecast", signal: AbortSignal.timeout(3_000) }),
		);
		expect(titleReads, "UNKNOWN: the attach never read the tab's title").toBeGreaterThan(0);
		if (!disconnects) {
			expect(result).toEqual({ page: tab.page });
			return;
		}
		const error = "error" in result ? result.error : "";
		expect(error).toContain("closed its DevTools connection");
		expect(error, "the report names the tab").toContain("oa-enumerated");
		expect(error, "and its URL").toContain(tab.url);
	}, 30_000);
}

// Review OA (Sol, finding 2): the relay's last /json listing is known while omp waits for a match there.
for (const disconnects of [false, true]) {
	test(`a relay ${disconnects ? "names its earlier listing when the connection closes during match polling" : "takes a match from its second listing"}`, async () => {
		const browser = new EventEmitter();
		let listings = 0;
		const prior = readFixture("oa-relay-prior", "/earlier", async () => "Earlier");
		const wanted = readFixture("oa-relay-wanted", "/forecast", async () => "Forecast");
		const cdp = Object.assign(browser, {
			connected: true,
			targets: () => [prior.target, wanted.target],
		}) as unknown as Browser;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				listings++;
				if (listings === 1) {
					return Response.json([{ type: "page", id: "oa-relay-prior", title: "Earlier", url: prior.url }]);
				}
				if (disconnects) browser.emit("disconnected");
				return Response.json([{ type: "page", id: "oa-relay-wanted", title: "Forecast", url: wanted.url }]);
			},
		});
		try {
			const result = await settled(
				pickElectronTarget(cdp, {
					matcher: "/forecast",
					relayJson: server.url.origin,
					signal: AbortSignal.timeout(3_500),
				}),
			);
			expect(listings, "UNKNOWN: the relay was not listed twice").toBe(2);
			if (!disconnects) {
				expect(result).toEqual({ page: wanted.page });
				return;
			}
			const error = "error" in result ? result.error : "";
			expect(error).toContain("closed its DevTools connection");
			expect(error, "the report names the tab the earlier listing had").toContain("oa-relay-prior");
			expect(error, "with its URL").toContain(prior.url);
			expect(error, "and its title").toContain("Earlier");
		} finally {
			server.stop(true);
		}
	}, 30_000);
}

// Review OA (Sol): without a target, the open's deadline cuts a title read, and the step names the tab.
for (const hangs of [false, true]) {
	test(`a targetless attach ${hangs ? "names the tab when the remaining open budget cuts a title read short" : "takes the same tab when its title answers"}`, async () => {
		let titleReads = 0;
		const tab = readFixture("oa-open-budget", "/desk", async () => {
			titleReads++;
			return hangs ? pending<string>() : "Desk";
		});
		const cdp = { targets: () => [tab.target] } as unknown as Browser;
		const steps: Array<string | null> = [];
		const began = performance.now();
		const result = await settled(
			pickElectronTarget(cdp, {
				deadline: Date.now() + 250,
				signal: AbortSignal.timeout(1_800),
				onStep: step => steps.push(step),
			}),
		);
		expect(titleReads, "UNKNOWN: the attach never read the tab's title").toBeGreaterThan(0);
		if (!hangs) {
			expect(result).toEqual({ page: tab.page });
			return;
		}
		expect("error" in result ? result.error : "", "the refusal names the tab").toContain("oa-open-budget");
		expect(steps.at(-1), "the step names the read").toContain(
			"without target, reading the URL and title of each tab",
		);
		expect(performance.now() - began, "by the open's 250 ms, not the 1.8 s watchdog").toBeLessThan(1_200);
	}, 30_000);
}

/** Open an alert() in `tab` and check that a direct title read hangs under it. */
async function holdWithAlert(tab: Page): Promise<{ dismiss: () => Promise<void> }> {
	let held: Dialog | undefined;
	const opened = Promise.withResolvers<void>();
	tab.on("dialog", shown => {
		held = shown;
		opened.resolve();
	});
	await tab.evaluate(() => {
		setTimeout(() => (globalThis as unknown as { alert(message: string): void }).alert("held"), 0);
	});
	const shown = await Promise.race([opened.promise.then(() => "shown"), Bun.sleep(5_000).then(() => "none")]);
	expect(shown, "UNKNOWN: no dialog opened").toBe("shown");
	const direct = await Promise.race([tab.title(), Bun.sleep(1_500).then(() => "TITLE-HUNG")]);
	expect(direct, "UNKNOWN: the title read did not hang under the dialog").toBe("TITLE-HUNG");
	return { dismiss: async () => await held?.dismiss().catch(() => undefined) };
}

// Review OA (Anthropic, Q8): an attach without a target names the tab it listed when Chromium dies during its read.
for (const hangs of [false, true]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`an attach without a target, Chromium dying 1 s in, ${hangs ? "names the tab whose title read hangs behind alert()" : "takes the tab whose title read answers first"}`,
		async () => {
			const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => html("Desk", "desk") });
			try {
				await withBareChromium(async (browser, _cdpUrl, kill) => {
					const tab = await browser.newPage();
					await tab.goto(`${server.url.origin}/desk`);
					const tabId = idOf(tab);
					if (hangs) await holdWithAlert(tab);
					const killer = setTimeout(kill, 1_000);
					try {
						const began = performance.now();
						const answer = await idOrError(pickElectronTarget(browser, { signal: AbortSignal.timeout(12_000) }));
						const elapsed = performance.now() - began;
						if (!hangs) {
							expect(answer).toEqual({ id: tabId });
							return;
						}
						expect(browser.connected, "UNKNOWN: the connection did not close").toBe(false);
						const error = errorOf(answer);
						expect(error).toContain("closed its DevTools connection");
						expect(error, "the report names the tab").toContain(`- ${tabId} `);
						expect(elapsed, "at once, not at the 8 s title budget").toBeLessThan(5_000);
					} finally {
						clearTimeout(killer);
					}
				});
			} finally {
				server.stop(true);
			}
		},
		60_000,
	);
}

// Review OA (Anthropic, Q1): an open with a target whose title read hangs times out naming the target, the step
// and the tab.
for (const variant of ["answers", "alert"] as const) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a connected open with a target whose tab's title read ${variant === "alert" ? "hangs times out naming the target, the step and the tab" : "answers opens the tab"}`,
		async () => {
			await withConnectedChromium(async rig => {
				rig.release();
				const tab = await rig.browser.newPage();
				await tab.goto(rig.start);
				const tabId = idOf(tab);
				expect(await tab.title(), "UNKNOWN: the tab does not show the title").toBe("First page");
				const hold = variant === "alert" ? await holdWithAlert(tab) : undefined;
				try {
					const began = performance.now();
					const outcome = await rig.open(variant === "alert" ? 4 : 20, {
						cdp_url: rig.cdpUrl,
						target: "First page",
					});
					const elapsed = performance.now() - began;
					const error = "error" in outcome ? String(outcome.error) : "";
					if (variant === "answers") {
						expect(error, "the control opens the tab").toBe("");
						return;
					}
					// The prelude can hand the call a budget a hair under the 4 s it asked for (3999.99ms in a harness run).
					expect(error, "the open ends at its own timeout").toMatch(
						/Browser open timed out after (?:3\d{3}(?:\.\d+)?|4000)ms while opening tab /,
					);
					expect(error, "naming the target it attaches for").toContain('for target "First page"');
					expect(error, "and the step").toContain("reading the URL and title of each tab");
					expect(error, "and the tab").toContain(`- ${tabId}  `);
					expect(elapsed, "by the open's 4 s budget").toBeLessThan(6_000);
				} finally {
					await hold?.dismiss();
				}
			});
		},
		60_000,
	);
}

// Review R1 (Sol, finding 1): a target that names the listed URL whole names that page, not a longer URL that holds it.
for (const moved of [false, true]) {
	test(`the tab the relay selects by its whole URL ${moved ? "that moves to a longer URL holding it is named in a refusal" : "that stays at that URL is taken"}`, async () => {
		const listedUrl = "http://127.0.0.1/docs/1";
		const nowUrl = moved ? "http://127.0.0.1/docs/10" : listedUrl;
		const relay = relayListing([{ id: "relay-docs-1", url: listedUrl, title: "Docs" }]);
		const tab = titledFixture("relay-docs-1", nowUrl, "Docs");
		const browser = { targets: () => [tab.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: listedUrl,
					relayJson: relay.url.origin,
					signal: AbortSignal.timeout(5_000),
				}),
			);
			if (!moved) {
				expect(answer).toEqual({ id: "relay-docs-1" });
				return;
			}
			const error = errorOf(answer);
			expect(error, "the tab is refused").toContain("no longer shows what /json listed it by");
			expect(error, "and named where it is now").toContain(`- relay-docs-1  Docs  ${nowUrl}`);
		} finally {
			relay.stop(true);
		}
	}, 30_000);
}

// Review R1 (Sol, finding 2): an attach for a target ends by the open's deadline as well as its own.
for (const hangs of [false, true]) {
	test(`an attach for a target whose tab's title read ${hangs ? "never answers ends by the open's deadline, 1.5 s away" : "answers takes the tab before the open's deadline"}`, async () => {
		let reads = 0;
		const tab = readFixture("target-open-deadline", "/desk", async () => {
			reads++;
			return hangs ? pending<string>() : "Desk";
		});
		const browser = { targets: () => [tab.target] } as unknown as Browser;
		const began = performance.now();
		const answer = await idOrError(
			pickElectronTarget(browser, {
				matcher: "/desk",
				deadline: Date.now() + 1_500,
				signal: AbortSignal.timeout(12_000),
			}),
		);
		const elapsed = Math.round(performance.now() - began);
		expect(reads, "UNKNOWN: the attach never read the title").toBeGreaterThan(0);
		if (!hangs) {
			expect(answer).toEqual({ id: "target-open-deadline" });
			return;
		}
		expect(elapsed, "the read is cut to the open's deadline, not the 8 s title budget").toBeLessThan(3_000);
		expect(errorOf(answer), "and the tab is named").toContain("- target-open-deadline ");
	}, 30_000);
}

// Review R1 (Sol, finding 2): without a target, a read that answers once the open's deadline has passed is not taken.
for (const late of [false, true]) {
	test(`an attach without a target ${late ? "refuses a tab whose title read answers only after the open's deadline" : "takes a tab whose title read answers before the open's deadline"}`, async () => {
		const realNow = Date.now.bind(Date);
		let offset = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		let reads = 0;
		const tab = readFixture("late-answer-tab", "/desk", async () => {
			reads++;
			// The read answers as the clock passes the open's deadline, before any timer can fire.
			if (late) offset = 6_000;
			return "Desk";
		});
		const browser = { targets: () => [tab.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { deadline: realNow() + 5_000, signal: AbortSignal.timeout(10_000) }),
			);
			expect(reads, "UNKNOWN: the attach never read the title").toBeGreaterThan(0);
			if (!late) {
				expect(answer).toEqual({ id: "late-answer-tab" });
				return;
			}
			const error = errorOf(answer);
			expect(error, "the tab is not taken").toContain("read only after the attach deadline");
			expect(error, "and it is named").toContain("- late-answer-tab ");
		} finally {
			clock.mockRestore();
		}
	}, 30_000);
}

// Review R1 (Sol, finding 3): a relay tab still loading its first document is waited for past the 2 s grace.
for (const commitsAfterMs of [150, 2_500]) {
	test(`a relay tab whose first document commits ${commitsAfterMs} ms in, ${commitsAfterMs > 2_000 ? "past" : "within"} the 2 s grace for a new tab, is taken`, async () => {
		const url = "http://127.0.0.1/report";
		const began = performance.now();
		const committed = () => performance.now() - began >= commitsAfterMs;
		let listings = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				listings++;
				const now = committed();
				return Response.json([
					{ type: "page", id: "relay-loading-1", title: now ? "Report" : "", url: now ? url : "" },
				]);
			},
		});
		const page = {
			target: () => target,
			url: () => (committed() ? url : ""),
			title: async () => (committed() ? "Report" : ""),
		} as unknown as Page;
		const target = {
			_targetId: "relay-loading-1",
			type: () => "page",
			url: () => (committed() ? url : ""),
			page: async () => page,
		} as unknown as Target;
		const browser = { targets: () => [target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: "/report",
					relayJson: server.url.origin,
					signal: AbortSignal.timeout(8_000),
				}),
			);
			expect(listings, "UNKNOWN: the relay listed the tab only once").toBeGreaterThan(1);
			expect(answer).toEqual({ id: "relay-loading-1" });
		} finally {
			server.stop(true);
		}
	}, 30_000);
}

// Review R1 (Sol, finding 3): Chrome can list a tab by the URL it is loading before its frame has a URL.
for (const pendingMs of [0, 300]) {
	test(`the tab the relay lists by the URL it ${pendingMs ? "is still loading is read again until that document commits, and taken" : "shows is taken"}`, async () => {
		const url = "http://127.0.0.1/wanted";
		const relay = relayListing([{ id: "relay-pending-1", url, title: "" }]);
		let began: number | undefined;
		const frameUrl = () => {
			began ??= performance.now();
			return performance.now() - began >= pendingMs ? url : "";
		};
		const page = { target: () => target, url: frameUrl, title: async () => "Wanted" } as unknown as Page;
		const target = {
			_targetId: "relay-pending-1",
			type: () => "page",
			url: () => url,
			page: async () => page,
		} as unknown as Target;
		const browser = { targets: () => [target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: "/wanted",
					relayJson: relay.url.origin,
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(began, "UNKNOWN: omp never read the tab's frame").toBeDefined();
			expect(answer).toEqual({ id: "relay-pending-1" });
		} finally {
			relay.stop(true);
		}
	}, 30_000);
}

// Review R1 (Sol, finding 4): a later look keeps the pages an earlier look listed, for a closed connection's report.
for (const vanishes of [false, true]) {
	test(`a tab listed on the first look ${vanishes ? "that is gone by the next look is still named" : "and listed again is named"} when the connection closes during that look`, async () => {
		const browser = new EventEmitter();
		const loading = pageFixture("earlier-tab", ":");
		let enumerations = 0;
		const cdp = Object.assign(browser, {
			connected: true,
			targets: () => {
				enumerations++;
				// The third enumeration is the wait's second look: the connection closes during it.
				if (enumerations < 3) return [loading.target];
				browser.emit("disconnected");
				return vanishes ? [] : [loading.target];
			},
		}) as unknown as Browser;
		const answer = await idOrError(
			pickElectronTarget(cdp, { matcher: "/wanted", signal: AbortSignal.timeout(5_000) }),
		);
		expect(enumerations, "UNKNOWN: the wait never looked a second time").toBeGreaterThanOrEqual(3);
		const error = errorOf(answer);
		expect(error).toContain("closed its DevTools connection");
		expect(error, "the report names the tab the first look listed").toContain("- earlier-tab ");
	}, 30_000);
}

// Review R1 (Sol, finding 5): while the relay is polled for a match, a timeout names the pages it listed last.
for (const held of [false, true]) {
	test(`a relay ${held ? "whose second listing never answers leaves the open a note naming the first listing's tab" : "takes a match from its second listing"}`, async () => {
		let listings = 0;
		const prior = readFixture("relay-first-listed", "/earlier", async () => "Earlier");
		const wanted = readFixture("relay-second-listed", "/forecast", async () => "Forecast");
		const cdp = { targets: () => [prior.target, wanted.target] } as unknown as Browser;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch() {
				listings++;
				if (listings === 1) {
					return Response.json([{ type: "page", id: "relay-first-listed", title: "Earlier", url: prior.url }]);
				}
				if (held) await pending<void>();
				return Response.json([{ type: "page", id: "relay-second-listed", title: "Forecast", url: wanted.url }]);
			},
		});
		const notes: Array<string | null> = [];
		try {
			const result = await settled(
				pickElectronTarget(cdp, {
					matcher: "/forecast",
					relayJson: server.url.origin,
					onWaiting: note => notes.push(note),
					signal: AbortSignal.timeout(held ? 800 : 3_500),
				}),
			);
			expect(listings, "UNKNOWN: the relay was not listed twice").toBe(2);
			if (!held) {
				expect(result).toEqual({ page: wanted.page });
				return;
			}
			expect("error" in result, "UNKNOWN: the attach did not end at the caller's timeout").toBe(true);
			const last = notes.at(-1) ?? "";
			expect(last, "the open keeps a note of what the attach waits for").toContain(
				'waiting for a page matching "/forecast"',
			);
			expect(last, "and the tab the first listing had").toContain("- relay-first-listed  Earlier  ");
		} finally {
			server.stop(true);
		}
	}, 30_000);
}

// Review R1 (Sol, finding 6): an open's result names other tabs as its open line names its own: no query, no fragment.
for (const query of [false, true]) {
	test(`a tie between tabs ${query ? "whose URLs carry a token query names them without it" : "with plain URLs names them by those URLs"}`, async () => {
		const suffix = query ? "?token=s3cr3t-value#frag" : "";
		const one = titledFixture("one", `http://127.0.0.1/wanted${suffix}`, "Same");
		const two = titledFixture("two", `http://127.0.0.1/wanted${suffix}`, "Same");
		const notes: string[] = [];
		const steps: Array<string | null> = [];
		const browser = { targets: () => [one.target, two.target] } as unknown as Browser;
		const answer = await idOrError(
			pickElectronTarget(browser, {
				matcher: "Same",
				onNote: note => notes.push(note),
				onStep: step => steps.push(step),
				signal: AbortSignal.timeout(5_000),
			}),
		);
		expect(answer).toEqual({ id: "one" });
		expect(notes, "the result says two tabs matched").toHaveLength(1);
		expect(notes[0], "naming the tab taken").toContain("- one  Same  http://127.0.0.1/wanted");
		expect(notes[0], "and the other").toContain("- two  Same  http://127.0.0.1/wanted");
		const shown = [notes[0], ...steps].join("\n");
		expect(shown, "no query or fragment in the note or the steps").not.toContain("s3cr3t");
		expect(shown).not.toContain("#frag");
	}, 30_000);
}

// Review R2 (Sol, finding 2): the attach's deadline is set as it starts; the relay's selected tab does not get a new one.
for (const late of [false, true]) {
	test(`the tab the relay selects 2.5 s into the attach, read ${late ? "11.5 s in, is refused by the deadline set when the attach started" : "9 s in, is taken"}`, async () => {
		const url = "http://127.0.0.1/wanted";
		const realNow = Date.now.bind(Date);
		let offset = 0;
		let start = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				// The relay's listing answers 2.5 s after the attach started.
				offset = start + 2_500 - realNow();
				return Response.json([{ type: "page", id: "wanted", url, title: "Wanted" }]);
			},
		});
		const tab = titledFixture("wanted", url, "Wanted");
		let attached = 0;
		const attach = vi.spyOn(tab.target, "page").mockImplementation(async () => {
			attached++;
			offset = start + (late ? 11_500 : 9_000) - realNow();
			return tab.page;
		});
		const browser = { targets: () => [tab.target] } as unknown as Browser;
		try {
			start = realNow();
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: "/wanted",
					relayJson: server.url.origin,
					deadline: start + 25_000,
					signal: AbortSignal.timeout(10_000),
				}),
			);
			expect(attached, "UNKNOWN: the selected tab was never read").toBe(1);
			if (!late) {
				expect(answer).toEqual({ id: "wanted" });
				return;
			}
			const error = errorOf(answer);
			expect(error, "the tab read past the attach's 10 s is not taken").toContain(
				"read only after the attach deadline",
			);
			expect(error, "and is named").toContain("- wanted ");
		} finally {
			now.mockRestore();
			attach.mockRestore();
			server.stop(true);
		}
	}, 30_000);
}

// Review R2 (Sol, finding 2): the enumeration after the relay's listing keeps the deadline set when the attach started.
for (const late of [false, true]) {
	test(`a tab the browser lists after the relay listed none, read ${late ? "11.5 s into the attach, is refused by its deadline" : "9 s into the attach, is taken"}`, async () => {
		const realNow = Date.now.bind(Date);
		let offset = 0;
		let start = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				// The relay's listing, with no page, answers 2.5 s after the attach started.
				offset = start + 2_500 - realNow();
				return Response.json([]);
			},
		});
		let reads = 0;
		const tab = readFixture("enumerated-after-relay", "/wanted", async () => {
			reads++;
			offset = start + (late ? 11_500 : 9_000) - realNow();
			return "Wanted";
		});
		const browser = { targets: () => [tab.target] } as unknown as Browser;
		try {
			start = realNow();
			const answer = await idOrError(
				pickElectronTarget(browser, {
					matcher: "/wanted",
					relayJson: server.url.origin,
					deadline: start + 25_000,
					signal: AbortSignal.timeout(10_000),
				}),
			);
			expect(reads, "UNKNOWN: the attach never read the tab").toBeGreaterThan(0);
			if (!late) {
				expect(answer).toEqual({ id: "enumerated-after-relay" });
				return;
			}
			const error = errorOf(answer);
			expect(error, "the tab read past the attach's 10 s is not taken").toContain(
				"read only after the attach deadline",
			);
			expect(error, "and is named").toContain("- enumerated-after-relay ");
		} finally {
			now.mockRestore();
			server.stop(true);
		}
	}, 30_000);
}

// Review R2 (Sol, finding 5): a relay wait that ends at the deadline without a match leaves the open its note.
for (const asks of ["refusal", "note"] as const) {
	test(`a relay whose listings never match by the open's deadline ${asks === "note" ? "leaves the open its waiting note, naming the listed tab" : "refuses, naming the listed tab"}`, async () => {
		const prior = readFixture("relay-never-matched", "/earlier", async () => "Earlier");
		const cdp = { targets: () => [prior.target] } as unknown as Browser;
		const relay = relayListing([{ id: "relay-never-matched", url: prior.url, title: "Earlier" }]);
		const notes: Array<string | null> = [];
		try {
			const result = await settled(
				pickElectronTarget(cdp, {
					matcher: "/forecast",
					relayJson: relay.url.origin,
					deadline: Date.now() + 400,
					onWaiting: note => notes.push(note),
					signal: AbortSignal.timeout(5_000),
				}),
			);
			const error = "error" in result ? result.error : "";
			expect(error, "the attach refuses").toContain('No page target matched "/forecast"');
			if (asks === "refusal") {
				expect(error, "naming the listed tab").toContain("relay-never-matched");
				return;
			}
			const last = notes.at(-1) ?? "";
			expect(last, "the open keeps a note of what the attach waited for").toContain(
				'waiting for a page matching "/forecast"',
			);
			expect(last, "and the tab the relay listed").toContain("- relay-never-matched  Earlier  ");
		} finally {
			relay.stop(true);
		}
	}, 30_000);
}

// Review R3 (Sol, finding 5): the open's note names the relay's last listing, one read as the deadline ends the wait too.
for (const asks of ["refusal", "note"] as const) {
	test(`a relay listing that changes as the open's deadline ends the wait ${asks === "note" ? "is the one the open's note names" : "is the one the refusal names"}`, async () => {
		const realNow = Date.now.bind(Date);
		let offset = 0;
		let start = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		let polls = 0;
		const relay = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				polls++;
				if (polls === 1) {
					return Response.json([
						{ type: "page", id: "earlier-tab", url: "http://127.0.0.1/earlier", title: "Earlier" },
					]);
				}
				// The next listing names another tab and answers at the open's deadline.
				offset = start + 1_000 - realNow();
				return Response.json([{ type: "page", id: "latest-tab", url: "http://127.0.0.1/latest", title: "Latest" }]);
			},
		});
		const notes: Array<string | null> = [];
		const browser = { targets: () => [] } as unknown as Browser;
		try {
			start = realNow();
			const result = await settled(
				pickElectronTarget(browser, {
					matcher: "/wanted",
					relayJson: relay.url.origin,
					deadline: start + 1_000,
					onWaiting: note => notes.push(note),
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(polls, "UNKNOWN: the relay was not listed again").toBe(2);
			const error = "error" in result ? result.error : "";
			expect(error, "the attach refuses").toContain('No page target matched "/wanted"');
			if (asks === "refusal") {
				expect(error, "naming the tab the relay listed last").toContain("- latest-tab  Latest  ");
				return;
			}
			expect(notes.at(-1) ?? "", "the open's note names the tab the relay listed last").toContain(
				"- latest-tab  Latest  ",
			);
		} finally {
			now.mockRestore();
			relay.stop(true);
		}
	}, 30_000);
}

// Review R3 (Sol, finding 5): the open's note names a tab the browser lists, and its title, as the deadline ends the wait.
for (const asks of ["refusal", "note"] as const) {
	test(`a tab the browser lists as the open's deadline ends the wait ${asks === "note" ? "is named with its title in the open's note" : "is named with its title in the refusal"}`, async () => {
		const realNow = Date.now.bind(Date);
		let offset = 0;
		let start = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const loading = pageFixture("loading", ":");
		let reads = 0;
		// Its title answers at the open's deadline.
		const latest = readFixture("latest-tab", "/latest", async () => {
			reads++;
			offset = start + 1_000 - realNow();
			return "Latest";
		});
		let looked = false;
		const browser = { targets: () => [looked ? latest.target : loading.target] } as unknown as Browser;
		const notes: Array<string | null> = [];
		try {
			start = realNow();
			const result = await settled(
				pickElectronTarget(browser, {
					matcher: "/wanted",
					deadline: start + 1_000,
					onWaiting: note => {
						if (note) looked = true;
						notes.push(note);
					},
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(reads, "UNKNOWN: the wait never read the tab the browser listed").toBe(1);
			const error = "error" in result ? result.error : "";
			expect(error, "the attach refuses").toContain('No page target matched "/wanted"');
			if (asks === "refusal") {
				expect(error, "naming the tab and its title").toContain("- latest-tab  Latest  ");
				return;
			}
			expect(notes.at(-1) ?? "", "the open's note names the tab and its title").toContain("- latest-tab  Latest  ");
		} finally {
			now.mockRestore();
		}
	}, 30_000);
}

// Review R3 (Sol, finding 5): the open's note names the relay's selected tab with the title omp read again last.
for (const asks of ["refusal", "note"] as const) {
	test(`the relay's selected tab, its title read again as the open's deadline passes, ${asks === "note" ? "is named with that title in the open's note" : "is named with that title in the refusal"}`, async () => {
		const realNow = Date.now.bind(Date);
		let offset = 0;
		let start = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		let polls = 0;
		const url = "http://127.0.0.1/w";
		const relay = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				polls++;
				return Response.json([
					polls === 1
						? { type: "page", id: "other", url: "http://127.0.0.1/other", title: "Other" }
						: { type: "page", id: "wanted", url, title: "Forecast" },
				]);
			},
		});
		let reads = 0;
		// Its title, read again once attached, still holds the target and answers at the open's deadline.
		const wanted = readFixture("wanted", "/w", async () => {
			reads++;
			offset = start + 1_000 - realNow();
			return "Forecast today";
		});
		const browser = { targets: () => [wanted.target] } as unknown as Browser;
		const notes: Array<string | null> = [];
		try {
			start = realNow();
			const result = await settled(
				pickElectronTarget(browser, {
					matcher: "forecast",
					relayJson: relay.url.origin,
					deadline: start + 1_000,
					onWaiting: note => notes.push(note),
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(polls, "UNKNOWN: the relay did not list the target on its second listing").toBe(2);
			expect(reads, "UNKNOWN: the selected tab's title was not read again").toBe(1);
			const error = "error" in result ? result.error : "";
			expect(error, "the tab read past the deadline is not taken").toContain("read only after the attach deadline");
			if (asks === "refusal") {
				expect(error, "naming the title read again").toContain("- wanted  Forecast today  ");
				return;
			}
			expect(notes.at(-1) ?? "", "the open's note names the title read again").toContain(
				"- wanted  Forecast today  ",
			);
		} finally {
			now.mockRestore();
			relay.stop(true);
		}
	}, 30_000);
}

// Review R3 (Sol, finding 5): the open's note names the tab a wait matched with the title omp read again last.
for (const asks of ["refusal", "note"] as const) {
	test(`a tab a wait matches, its title read again as the open's deadline passes, ${asks === "note" ? "is named with that title in the open's note" : "is named with that title in the refusal"}`, async () => {
		const realNow = Date.now.bind(Date);
		let offset = 0;
		let start = 0;
		const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const loading = pageFixture("loading", ":");
		let reads = 0;
		// Its first title read matches; the read again still holds the target and answers at the open's deadline.
		const wanted = readFixture("wanted", "/w", async () => {
			reads++;
			if (reads === 1) return "Forecast";
			offset = start + 1_000 - realNow();
			return "Forecast today";
		});
		let looked = false;
		const browser = { targets: () => [looked ? wanted.target : loading.target] } as unknown as Browser;
		const notes: Array<string | null> = [];
		try {
			start = realNow();
			const result = await settled(
				pickElectronTarget(browser, {
					matcher: "forecast",
					deadline: start + 1_000,
					onWaiting: note => {
						if (note) looked = true;
						notes.push(note);
					},
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(reads, "UNKNOWN: the matched tab's title was not read again").toBe(2);
			const error = "error" in result ? result.error : "";
			expect(error, "the tab read past the deadline is not taken").toContain("read only after the attach deadline");
			if (asks === "refusal") {
				expect(error, "naming the title read again").toContain("- wanted  Forecast today  ");
				return;
			}
			expect(notes.at(-1) ?? "", "the open's note names the title read again").toContain(
				"- wanted  Forecast today  ",
			);
		} finally {
			now.mockRestore();
		}
	}, 30_000);
}
