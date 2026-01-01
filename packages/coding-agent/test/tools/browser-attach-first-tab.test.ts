/**
 * The wait an attach makes for the target an open names (`pickElectronTarget`, `attach.ts`):
 * - a page the wait delivers is taken only inside the attach deadline,
 * - every pass of the wait keeps the unreadable-tab guard the first discovery applies,
 * - a closed DevTools connection ends the wait at once and says so,
 * - a tab that exists but has not committed its first document is waited for, while a browser whose
 *   pages have all committed still refuses a name it does not have at once,
 * - a caller timeout shorter than the attach deadline names the target and the pages found so far.
 */

import { expect, test, vi } from "bun:test";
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
	RENDERER_PRIORITY_ARGS,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { Browser, Page, Target } from "puppeteer-core";
import { chromiumAvailable, chromiumDevToolsListening } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

function pageFixture(id: string, url: string) {
	const target = { _targetId: id, type: () => "page", page: async () => page } as unknown as Target;
	const page = { target: () => target, url: () => url, title: async () => "" } as unknown as Page;
	return { target, page };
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
				expect("error" in answer ? answer.error : "").toContain("within 10s");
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
				expect("error" in answer ? answer.error : "").toContain("not ready");
			}
		} finally {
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
		open: (timeoutSeconds: number) => Promise<{ result: unknown } | { error: unknown }>;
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
					open: timeoutSeconds =>
						prelude
							.invoke(
								{ action: "open", name, app: { cdp_url: cdpUrl, target: start }, timeout: timeoutSeconds },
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

test.skipIf(!CHROMIUM_AVAILABLE)(
	"a closed DevTools connection ends the wait at once",
	async () => {
		const executable = await ensureChromiumExecutable();
		if (!executable) throw new Error("Expected a Chromium executable");
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-first-tab-gone-"));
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
				`--user-data-dir=${root}`,
				`--remote-debugging-port=${port}`,
			],
			{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
		const abort = new AbortController();
		try {
			await chromiumDevToolsListening(child);
			const puppeteer = await loadPuppeteer();
			const browser = await puppeteer.connect({ browserURL: cdpUrl, defaultViewport: null });
			try {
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
				const picked = pickElectronTarget(browser, {
					matcher: "http://127.0.0.1/never-opened",
					signal: abort.signal,
				}).then(
					page => ({ page }),
					(error: unknown) => ({ error: String(error) }),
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
					expect(elapsed, "a browser that is gone cannot deliver the target this open asked for").toBeLessThan(
						2_000,
					);
				} finally {
					abort.abort();
					await picked;
					targets.mockRestore();
				}
			} finally {
				if (browser.connected) await browser.disconnect();
			}
		} finally {
			await gracefulKillTreeOnce(child.pid);
			await child.exited;
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	45_000,
);

test.skipIf(!CHROMIUM_AVAILABLE)(
	"a live browser with no tab still uses its whole deadline and reports what it found",
	async () => {
		const executable = await ensureChromiumExecutable();
		if (!executable) throw new Error("Expected a Chromium executable");
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-first-tab-none-"));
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
				`--user-data-dir=${root}`,
				`--remote-debugging-port=${port}`,
			],
			{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
		const abort = new AbortController();
		try {
			await chromiumDevToolsListening(child);
			const puppeteer = await loadPuppeteer();
			const browser = await puppeteer.connect({ browserURL: cdpUrl, defaultViewport: null });
			try {
				const began = performance.now();
				const picked = pickElectronTarget(browser, {
					matcher: "http://127.0.0.1/never-opened",
					signal: abort.signal,
				}).then(
					page => ({ page }),
					(error: unknown) => ({ error: String(error) }),
				);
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
				if (browser.connected) await browser.disconnect();
			}
		} finally {
			await gracefulKillTreeOnce(child.pid);
			await child.exited;
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	45_000,
);
