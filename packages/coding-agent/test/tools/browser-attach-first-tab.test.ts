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
 * - a refusal names the tab: a first-tab wait that sees none names the target, a discarded relay tab is
 *   named by id, title and URL, and active relay tabs read past their shared deadline are named,
 * - a target id names its tab even while another tab cannot be read,
 * - a closed DevTools connection is reported at once, on every path, a connection closed before the
 *   attach included, and names the tabs the relay's /json listed,
 * - a tab that exists but has not committed its first document is waited for, while a browser whose
 *   pages have all committed still refuses a name it does not have at once,
 * - a caller timeout shorter than the attach deadline names the target and the pages found so far, and
 *   an open's timeout names the attach's step and the target, or that it has none.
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
	const target = { _targetId: id, type: () => "page", page: async () => page } as unknown as Target;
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

for (const losesFrame of [false, true]) {
	test(`the wait ${losesFrame ? "refuses and names a matching tab that loses its frame before its URL is read" : "takes a matching tab whose URL it reads"}`, async () => {
		const loading = pageFixture("loading", ":");
		const preferred = pageFixture("preferred", "http://127.0.0.1/wanted/one");
		const alternate = pageFixture("alternate", "http://127.0.0.1/wanted/two");
		let looked = false;
		let urlReads = 0;
		// The look that finds the tab reads its frame; the frame is gone by the time its URL and title are read.
		const url = vi.spyOn(preferred.page, "url").mockImplementation(() => {
			urlReads++;
			if (losesFrame && urlReads > 1) throw new Error("Frame detached");
			return "http://127.0.0.1/wanted/one";
		});
		const title = vi.spyOn(preferred.page, "title");
		if (losesFrame) title.mockRejectedValue(new Error("Frame detached"));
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
			expect(looked && urlReads > 1, "UNKNOWN: the tab was not read both when found and when matched").toBe(true);
			if (losesFrame) {
				expect(answer, "a tab omp cannot read is never replaced by a different tab").toHaveProperty("error");
				const error = "error" in answer ? answer.error : "";
				expect(error).toContain("not ready");
				expect(error, "the refusal names the target").toContain('matching "/wanted"');
				expect(error, "and the tab").toContain("- preferred ");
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
		/** Open the tab; `app` replaces the default, the start page as `app.target`. */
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
				await Promise.race([
					rig.requested,
					Bun.sleep(5_000).then(() => {
						throw new Error("Chromium never requested the start page");
					}),
				]);
				if (committedFirst) {
					rig.release();
					await Promise.race([
						rig.committed,
						Bun.sleep(5_000).then(() => {
							throw new Error("the start page never committed");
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
		45_000,
	);
}

for (const timeoutSeconds of [25, 5]) {
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`an open whose target never comes names it and the pages found (timeout ${timeoutSeconds}s)`,
		async () => {
			await withConnectedChromium(async rig => {
				const opening = rig.open(timeoutSeconds);
				expect(await Promise.race([rig.beganWaiting, opening])).toBe("waiting");
				const created = await fetch(`${rig.cdpUrl}/json/new?about:blank`, {
					method: "PUT",
					signal: AbortSignal.timeout(5_000),
				});
				expect(created.status, await created.text()).toBe(200);
				const outcome = await opening;
				const error = "error" in outcome ? String(outcome.error) : "";
				expect(error, "the open fails").not.toBe("");
				expect(error, "it names the target the open asked for").toContain(rig.start);
				expect(error, "and the page it did find").toContain("about:blank");
			});
		},
		45_000,
	);
}

/** A Chromium that starts with no window, and a DevTools client of the test's own connected to it. */
async function withBareChromium(
	body: (browser: Browser, cdpUrl: string) => Promise<void>,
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
			await body(browser, cdpUrl);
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
		const wanted = "http://127.0.0.1/wanted/one";
		let current = "about:blank";
		let titleReads = 0;
		const arriving = titledFixture("arriving", current, "");
		const url = vi.spyOn(arriving.page, "url").mockImplementation(() => current);
		const title = vi.spyOn(arriving.page, "title").mockImplementation(async () => {
			titleReads++;
			if (titleReads > 1) return "One";
			// The tab commits the target's document during its first title read.
			current = wanted;
			if (titleFails) throw new Error("Execution context was destroyed, most likely because of a navigation.");
			return "";
		});
		const later = titledFixture("later", "http://127.0.0.1/wanted/two", "Two");
		const browser = { targets: () => [arriving.target, later.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher: "/wanted", signal: AbortSignal.timeout(5_000) }),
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
	test(`a matching tab ${navigates ? "that navigates after its own reads, while another tab is read, is refused" : "that stays put while another tab is read is taken"}`, async () => {
		const wanted = "http://127.0.0.1/wanted/one";
		let current = wanted;
		const preferred = titledFixture("preferred", wanted, "One");
		const url = vi.spyOn(preferred.page, "url").mockImplementation(() => current);
		const slow = titledFixture("slow", "http://127.0.0.1/other", "Other");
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
				// The relay path set its 10 s deadline just before this wait; the target comes 100 ms before it.
				offset = 9_900;
				delivered = performance.now();
				return wanted.target;
			},
		} as unknown as Browser;
		try {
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

for (const otherReadable of [true, false]) {
	test(`a target id names its tab ${otherReadable ? "ahead of a tab whose URL holds the id" : "even while another tab cannot be read"}`, async () => {
		const wanted = titledFixture("exact-id", "http://127.0.0.1/wanted", "Wanted");
		const other = titledFixture("other", "http://127.0.0.1/exact-id", "Other tab");
		const attach = vi.spyOn(other.target, "page");
		if (!otherReadable) attach.mockResolvedValue(null);
		const browser = { targets: () => [other.target, wanted.target] } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, { matcher: "exact-id", signal: AbortSignal.timeout(5_000) }),
			);
			expect(attach, "UNKNOWN: the attach never tried the other tab").toHaveBeenCalled();
			expect(answer).toEqual({ id: "exact-id" });
		} finally {
			attach.mockRestore();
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

for (const change of ["none", "url", "title", "reload", "title-tie"] as const) {
	const what = {
		none: "stays put: it is taken",
		url: "moves to another URL (pushState): it is not taken",
		title: "changes its title at the same URL: it is not taken by the title it had",
		reload: "reloads into another document at the same URL: it is not taken by the title it had",
		"title-tie": "changes its title at the same URL while another tab still matches: it is not taken",
	}[change];
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a real tab matched by its title that, while another tab is still read, ${what}`,
		async () => {
			let expired = false;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const { pathname } = new URL(request.url);
					if (pathname === "/one") return html(expired ? "Session expired" : "Wanted Report one", "one");
					if (pathname === "/two-tie") return html("Wanted Report two", "two");
					return html("Other two", "two");
				},
			});
			try {
				await withBareChromium(
					async browser => {
						const first = await browser.newPage();
						await first.goto(`http://127.0.0.1:${server.port}/one`);
						const second = await browser.newPage();
						await second.goto(`http://localhost:${server.port}/${change === "title-tie" ? "two-tie" : "two"}`);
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
										else if (kind === "title" || kind === "title-tie") view.document.title = "Inbox";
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
							if (change === "title" || change === "title-tie") {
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
								expect(notes, "no tie").toEqual([]);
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
				offset = 9_990;
				delivered = performance.now();
				return target;
			},
		} as unknown as Browser;
		try {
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

for (const late of [false, true]) {
	test(`two active relay tabs ${late ? "read only past their shared 10 s deadline give a refusal naming both" : "read within it give the visible one"}`, async () => {
		const tabs = ["window-one", "window-two"].map((id, index) => {
			const url = `http://127.0.0.1/${id}`;
			const page = {
				target: () => target,
				url: () => url,
				title: async () => id,
				evaluate: async () => index === 1,
			} as unknown as Page;
			const target = {
				_targetId: id,
				type: () => "page",
				url: () => url,
				page: async () => page,
			} as unknown as Target;
			return { id, url, page, target };
		});
		const relay = relayListing(tabs.map(tab => ({ id: tab.id, url: tab.url, title: tab.id, active: "true" })));
		const start = Date.now();
		let clock = start;
		const looked: string[] = [];
		const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
		const targets = tabs.map(tab => ({
			...tab.target,
			page: async () => {
				looked.push(tab.id);
				clock += late ? 6_000 : 1_000;
				return tab.page;
			},
		}));
		const browser = { targets: () => targets } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					preferVisible: true,
					relayJson: relay.url.origin,
					signal: AbortSignal.timeout(5_000),
				}),
			);
			expect(looked[0], "UNKNOWN: the first active tab was not read").toBe("window-one");
			if (!late) {
				expect(looked).toEqual(["window-one", "window-two"]);
				expect(answer).toEqual({ id: "window-two" });
				return;
			}
			const error = errorOf(answer);
			expect(error, "no tab read past the deadline is taken").toContain("deadline");
			expect(error, "the refusal names the active tabs").toContain("- window-one ");
			expect(error).toContain("- window-two ");
		} finally {
			now.mockRestore();
			relay.stop(true);
		}
	}, 30_000);
}

for (const unreadable of [false, true]) {
	test(`two active relay tabs, neither in the foreground, ${unreadable ? "one of which omp cannot attach to give a refusal naming that tab and why" : "both readable give the first"}`, async () => {
		const tabs = ["window-one", "window-two"].map(id => {
			const url = `http://127.0.0.1/${id}`;
			const page = {
				target: () => target,
				url: () => url,
				title: async () => id,
				evaluate: async () => false,
			} as unknown as Page;
			const target = {
				_targetId: id,
				type: () => "page",
				url: () => url,
				page: async () => (unreadable && id === "window-one" ? null : page),
			} as unknown as Target;
			return { id, url, page, target };
		});
		const relay = relayListing(tabs.map(tab => ({ id: tab.id, url: tab.url, title: tab.id, active: "true" })));
		const browser = { targets: () => tabs.map(tab => tab.target) } as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					preferVisible: true,
					relayJson: relay.url.origin,
					signal: AbortSignal.timeout(5_000),
				}),
			);
			if (!unreadable) {
				expect(answer).toEqual({ id: "window-one" });
				return;
			}
			const error = errorOf(answer);
			expect(error).toContain("not ready");
			expect(error, "the refusal names the tab omp could not read, and why").toContain(
				"- window-one  window-one  http://127.0.0.1/window-one  (omp could not attach to it)",
			);
			expect(error, "and not the tab it read").not.toContain("- window-two ");
		} finally {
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
				const answer = await idOrError(
					pickElectronTarget(browser, { preferVisible: true, signal: AbortSignal.timeout(9_500) }),
				);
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

for (const disconnects of [false, true]) {
	test(`two active relay tabs ${disconnects ? "are named when the browser closes its DevTools connection while omp attaches to them" : "give the first while the DevTools connection stays open"}`, async () => {
		const events = new EventEmitter();
		const tabs = ["window-one", "window-two"].map(id => {
			const url = `http://127.0.0.1/${id}`;
			const page = {
				target: () => target,
				url: () => url,
				title: async () => id,
				evaluate: async () => false,
			} as unknown as Page;
			const target = {
				_targetId: id,
				type: () => "page",
				url: () => url,
				page: async () => {
					if (!disconnects || id !== "window-one") return page;
					events.emit("disconnected");
					return await new Promise<Page>(() => {});
				},
			} as unknown as Target;
			return { id, url, target };
		});
		const relay = relayListing(tabs.map(tab => ({ id: tab.id, url: tab.url, title: tab.id, active: "true" })));
		const browser = Object.assign(events, { targets: () => tabs.map(tab => tab.target) }) as unknown as Browser;
		try {
			const answer = await idOrError(
				pickElectronTarget(browser, {
					preferVisible: true,
					relayJson: relay.url.origin,
					signal: AbortSignal.timeout(5_000),
				}),
			);
			if (!disconnects) {
				expect(answer).toEqual({ id: "window-one" });
				return;
			}
			const error = errorOf(answer);
			expect(error).toContain("closed its DevTools connection");
			expect(error, "the report names the active tabs /json listed").toContain(
				"- window-one  window-one  http://127.0.0.1/window-one",
			);
			expect(error).toContain("- window-two  window-two  http://127.0.0.1/window-two");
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

for (const variant of ["answers", "alert", "alert, the open's own timer silent"] as const) {
	const what =
		variant === "answers"
			? "answers opens the tab"
			: `hangs behind alert() times out naming the target and the step${variant === "alert" ? "" : ", by the deadline alone"}`;
	test.skipIf(!CHROMIUM_AVAILABLE)(
		`a connected open without a target whose tab's title read ${what}`,
		async () => {
			// In the silent row the open's own 4 s timer never fires: only the deadline the attach's steps end by
			// can end the open, and the open must still report its timeout.
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			const silent =
				variant === "alert, the open's own timer silent"
					? vi
							.spyOn(AbortSignal, "timeout")
							.mockImplementation(ms => (ms === 4_000 ? new AbortController().signal : realTimeout(ms)))
					: undefined;
			try {
				await withConnectedChromium(async rig => {
					rig.release();
					const tab = await rig.browser.newPage();
					await tab.goto(rig.start);
					const tabId = idOf(tab);
					let held: Dialog | undefined;
					const opened = Promise.withResolvers<void>();
					tab.on("dialog", shown => {
						held = shown;
						opened.resolve();
					});
					try {
						if (variant !== "answers") {
							await tab.evaluate(() => {
								setTimeout(() => (globalThis as unknown as { alert(message: string): void }).alert("held"), 0);
							});
							const shown = await Promise.race([
								opened.promise.then(() => "shown"),
								Bun.sleep(5_000).then(() => "none"),
							]);
							expect(shown, "UNKNOWN: no dialog opened").toBe("shown");
							const direct = await Promise.race([tab.title(), Bun.sleep(1_500).then(() => "TITLE-HUNG")]);
							expect(direct, "UNKNOWN: the title read did not hang under the dialog").toBe("TITLE-HUNG");
						}
						const began = performance.now();
						const outcome = await rig.open(4, { cdp_url: rig.cdpUrl });
						const elapsed = Math.round(performance.now() - began);
						const error = "error" in outcome ? String(outcome.error) : "";
						if (variant === "answers") {
							expect(error).toBe("");
							return;
						}
						expect(error, "the open ends at its own timeout").toContain("Browser open timed out after 4000ms");
						expect(error, "naming the target it lacks").toContain("without app.target");
						expect(error, "and the step").toContain("reading the URL and title of each tab");
						expect(error, "and the tab").toContain(`- ${tabId}  `);
						expect(elapsed, "the attach's steps end by the open's 4 s deadline, not its own 8 s").toBeLessThan(
							6_000,
						);
					} finally {
						await held?.dismiss().catch(() => undefined);
					}
				});
			} finally {
				silent?.mockRestore();
			}
		},
		60_000,
	);
}
