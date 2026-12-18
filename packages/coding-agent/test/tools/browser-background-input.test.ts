import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import {
	acquireBrowser,
	type BrowserHandle,
	type BrowserKind,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { waitForRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import {
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import puppeteer, { type Browser, type Page, type WebWorker } from "puppeteer-core";
import {
	chromiumAvailable,
	cleanUpAll,
	launchWithExtensionReady,
	makeTestProfileDir,
	TEST_CHROMIUM_ARGS,
} from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const ASSETS = path.resolve(import.meta.dir, "../../src/tools/browser/relay/extension-assets");

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

const site = Bun.serve({
	port: 0,
	fetch(request) {
		const html =
			new URL(request.url).pathname === "/target"
				? `<title>Target</title><button onclick="this.textContent='clicked'">Click</button><p id="hover" onmouseover="this.textContent='hovered'">Hover</p>`
				: "<title>Human</title><h1>Keep me</h1>";
		return new Response(html, { headers: { "Content-Type": "text/html" } });
	},
});
const origin = `http://127.0.0.1:${site.port}`;
afterAll(() => site.stop(true));

/** Opens the user's tab selected and the tab omp will drive in the background, which therefore reads hidden. */
async function openTabs(browser: Browser, openBackground: (url: string) => Promise<unknown>): Promise<Page> {
	const human = await browser.newPage();
	await human.goto(`${origin}/human`);
	await human.bringToFront();
	await openBackground(`${origin}/target`);
	const target = await (await browser.waitForTarget(t => t.url() === `${origin}/target`)).page();
	if (!target) throw new Error("Missing background page");
	await target.waitForFunction("document.readyState === 'complete'");
	expect(await target.evaluate(() => document.visibilityState)).toBe("hidden");
	return target;
}

/** Resolves once the page reads hidden: a session ends after omp's connection closes, a beat after the release. */
async function waitHidden(target: Page): Promise<void> {
	// rAF polling would never fire in the hidden tab this waits for.
	await target.waitForFunction(() => document.visibilityState === "hidden", { polling: 50, timeout: 5_000 });
}

/** Hovers and clicks the background page through omp, then releases it; hover needs a rendered frame, which a hidden tab never produces. */
async function driveAndRelease(kind: BrowserKind, target: Page): Promise<void> {
	const handle: BrowserHandle = await acquireBrowser(kind, { cwd: process.cwd() });
	const name = `background-${kind.kind}-${process.pid}`;
	try {
		await acquireTab(name, handle, { target: "Target", timeoutMs: 15_000 });
		const result = await runInTab(name, {
			code: "await tab.hover('#hover'); await tab.click('button'); return [await tab.text('#hover'), await tab.text('button')];",
			timeoutMs: 10_000,
			session,
		});
		expect(result.returnValue).toEqual(["hovered", "clicked"]);
		await releaseTab(name);
		// The page must not stay focus-emulated once omp lets it go.
		await waitHidden(target);
	} finally {
		await releaseTab(name).catch(() => undefined);
		await releaseBrowser(handle, { kill: false });
	}
}

interface RelayFixture {
	cdpUrl: string;
	/** The relay extension's service worker, for reading Chrome's own tab state. */
	extension: WebWorker;
	/** The page omp drives, open in a background tab. */
	target: Page;
}

/**
 * The relay fixture's one readiness deadline, from the launch call to the extension's service worker: Chromium's
 * start, the extension install and the worker's registration. 600 launches of this fixture under a 4-CPU load
 * (build Jobs infra-tsca-rx-diag-bgfile-*) took at most 6.2 s for all three, with the profile on disk.
 */
const RELAY_READY_MS = 15_000;

/** Headless Chromium running the real relay extension against a relay on a free port, with the tabs of {@link openTabs}. */
async function withRelay(run: (fixture: RelayFixture) => Promise<void>): Promise<void> {
	const port = await findFreeCdpPort();
	const server = startRelayServer({ port, group: false });
	let extensionDir: string | undefined;
	let profileDir: string | undefined;
	let browser: Browser | undefined;
	let failure: { error: unknown } | undefined;
	try {
		extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-background-"));
		profileDir = await makeTestProfileDir("omp-relay-background-profile-");
		for (const file of ["manifest.json", "options.html", "options.js"]) {
			await fs.copyFile(path.join(ASSETS, `${file}.txt`), path.join(extensionDir, file));
		}
		const background = await Bun.file(path.join(ASSETS, "background.js.txt")).text();
		// Point the disposable extension at this relay before its code can dial a user's default relay.
		await Bun.write(
			path.join(extensionDir, "background.js"),
			`chrome.storage.local.set({ port: ${port} }).then(() => {\n${background}\n});`,
		);
		// Set once, before resolving the executable, which spends from it too.
		const readyBy = performance.now() + RELAY_READY_MS;
		const launchProfile = profileDir;
		const launchExtension = extensionDir;
		const launched = await launchWithExtensionReady(
			async () => ({
				executablePath: await ensureChromiumExecutable(),
				headless: true,
				// The readiness deadline bounds the start, not Puppeteer's own launch limit.
				timeout: 0,
				pipe: true,
				userDataDir: launchProfile,
				enableExtensions: [launchExtension],
				args: [...TEST_CHROMIUM_ARGS, "--no-first-run", "--no-default-browser-check", "--use-mock-keychain"],
			}),
			{ readyBy },
			async (launchedBrowser, remainingMs) =>
				await (
					await launchedBrowser.waitForTarget(target => target.type() === "service_worker", {
						timeout: remainingMs(),
					})
				).worker(),
		);
		browser = launched.browser;
		const extension = launched.ready;
		if (!extension) throw new Error("Missing relay extension worker");
		const cdpUrl = `http://127.0.0.1:${port}`;
		expect(await waitForRelayExtension(cdpUrl)).toBe("ready");
		const target = await openTabs(browser, url =>
			extension.evaluate(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false })`),
		);
		await run({ cdpUrl, extension, target });
	} catch (error) {
		failure = { error };
		throw error;
	} finally {
		// Each removal runs whatever failed before it: the profile is ours, not Puppeteer's.
		await cleanUpAll(
			[
				() => browser?.close(),
				() => server.stop(),
				() => extensionDir && removeWithRetries(extensionDir),
				() => profileDir && removeWithRetries(profileDir),
			],
			failure,
		);
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("background tab input", () => {
	it("drives a relay tab in the background without selecting it", async () => {
		await withRelay(async ({ cdpUrl, extension, target }) => {
			// The relay keeps the tab's debugger session after omp lets go, so the release must end the emulation itself.
			await driveAndRelease({ kind: "relay", cdpUrl }, target);
			expect(
				await extension.evaluate(
					"chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(tabs => tabs[0]?.url)",
				),
			).toBe(`${origin}/human`);
		});
	}, 60_000);

	it("keeps a relay page driveable through a second named tab after the first is released", async () => {
		await withRelay(async ({ cdpUrl, target }) => {
			const handle = await acquireBrowser({ kind: "relay", cdpUrl }, { cwd: process.cwd() });
			const names = [`background-first-${process.pid}`, `background-second-${process.pid}`];
			try {
				for (const name of names) await acquireTab(name, handle, { target: "Target", timeoutMs: 15_000 });
				await releaseTab(names[0]!);
				const result = await runInTab(names[1]!, {
					code: "await tab.hover('#hover'); return await tab.text('#hover');",
					timeoutMs: 10_000,
					session,
				});
				expect(result.returnValue).toBe("hovered");
				await releaseTab(names[1]!);
				await waitHidden(target);
			} finally {
				for (const name of names) await releaseTab(name).catch(() => undefined);
				await releaseBrowser(handle, { kill: false });
			}
		});
	}, 60_000);

	it("ends a relay page's emulation when its tab worker dies without closing", async () => {
		await withRelay(async ({ cdpUrl, target }) => {
			const handle = await acquireBrowser({ kind: "relay", cdpUrl }, { cwd: process.cwd() });
			const name = `background-killed-${process.pid}`;
			// Another live tab keeps omp's relay connection, and with it the page's debugger session, attached.
			const other = `background-other-${process.pid}`;
			try {
				await acquireTab(other, handle, { target: "Human", timeoutMs: 15_000 });
				await acquireTab(name, handle, { target: "Target", timeoutMs: 15_000 });
				expect(await target.evaluate(() => document.visibilityState)).toBe("visible");
				const tab = getTabsMapForTest().get(name);
				if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
				await tab.worker.terminate();
				await releaseTab(name);
				await waitHidden(target);
			} finally {
				for (const tab of [name, other]) await releaseTab(tab).catch(() => undefined);
				await releaseBrowser(handle, { kill: false });
			}
		});
	}, 60_000);

	it("drives an app.cdp_url tab in the background", async () => {
		const port = await findFreeCdpPort();
		const browser = await puppeteer.launch({
			executablePath: await ensureChromiumExecutable(),
			headless: true,
			timeout: 0,
			args: [
				...TEST_CHROMIUM_ARGS,
				"--no-first-run",
				"--no-default-browser-check",
				"--use-mock-keychain",
				`--remote-debugging-port=${port}`,
			],
		});
		try {
			const root = await browser.target().createCDPSession();
			const target = await openTabs(browser, url => root.send("Target.createTarget", { url, background: true }));
			await driveAndRelease({ kind: "connected", cdpUrl: `http://127.0.0.1:${port}` }, target);
		} finally {
			await browser.close();
		}
	}, 60_000);
});
