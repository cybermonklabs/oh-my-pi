import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import * as puppeteerCore from "puppeteer-core";
import puppeteer, { type Browser, Connection, type LaunchOptions } from "puppeteer-core";
import {
	browsersUsing,
	chromiumAvailable,
	cleanUpAll,
	makeTestProfileDir,
	processGroupAlive,
	TEST_CHROMIUM_ARGS,
} from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

async function launchOptions(userDataDir: string, extensionDirs: string[]): Promise<LaunchOptions> {
	return {
		executablePath: await ensureChromiumExecutable(),
		headless: true,
		timeout: 0,
		pipe: true,
		// Nothing but the installs to wait for: launch's own wait for the first page target is another delay.
		waitForInitialPage: false,
		userDataDir,
		enableExtensions: extensionDirs,
		args: [...TEST_CHROMIUM_ARGS, "--no-first-run", "--no-default-browser-check", "--use-mock-keychain"],
	};
}

async function writeExtension(name: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-launch-extensions-"));
	await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name, version: "1.0" }));
	return dir;
}

/**
 * The scan of /proc for processes naming the profile, Linux only: a second look beside the process group, which
 * shows the group check can see this browser. Elsewhere it says so and checks nothing.
 */
async function profileUsers(userDataDir: string): Promise<number[] | undefined> {
	if (process.platform === "linux") return await browsersUsing(userDataDir);
	console.warn(`puppeteer-launch-extensions: no /proc on ${process.platform}; the profile scan is not checked`);
	return undefined;
}

/**
 * Whether the browser's process group still has a member 2 s after its main process exited: the zygotes it leaves
 * are reaped a beat after, by whoever adopts them. A launch that leaves its browser running keeps the group for good.
 * The profile scan runs only after this drain.
 */
async function groupLeftAfterClose(pid: number): Promise<boolean> {
	const until = performance.now() + 2_000;
	while (await processGroupAlive(pid)) {
		if (performance.now() > until) return true;
		await Bun.sleep(50);
	}
	return false;
}

/** The prototype of puppeteer-core's CDP browser class, exported at run time but not in its types. */
function cdpBrowserPrototype(): {
	installExtension: (this: Browser, ...args: unknown[]) => Promise<string>;
	close: (this: Browser) => Promise<void>;
} {
	const runtimeExports: Record<string, unknown> = puppeteerCore;
	const cdpBrowser = runtimeExports.CdpBrowser;
	if (typeof cdpBrowser !== "function") throw new Error("puppeteer-core no longer exports CdpBrowser");
	return cdpBrowser.prototype;
}

/**
 * Records each browser Puppeteer asks to install an extension, and its pid: the one way to see a launch that rejects.
 */
function recordInstallingBrowsers(): { browsers: Browser[]; pids: number[]; restore(): void } {
	const proto = cdpBrowserPrototype();
	const install = proto.installExtension;
	const browsers: Browser[] = [];
	const pids: number[] = [];
	proto.installExtension = function (...args) {
		browsers.push(this);
		const pid = this.process()?.pid;
		if (pid !== undefined) pids.push(pid);
		return install.apply(this, args);
	};
	return { browsers, pids, restore: () => void (proto.installExtension = install) };
}

// The puppeteer-core patch's backport of puppeteer/puppeteer#15869: `launch` with `enableExtensions` paths awaits
// each install, and a failed install closes the browser and rejects the launch. "Closed" is the launch's own process
// identity: its process group on Linux and macOS, its process tree on Windows.
describe.skipIf(!CHROMIUM_AVAILABLE)("puppeteer launch with extensions", () => {
	it("returns only after Chrome has answered every extension install", async () => {
		const userDataDir = await makeTestProfileDir("omp-launch-extensions-profile-");
		const first = await writeExtension("Launch probe A");
		const second = await writeExtension("Launch probe B");
		const events: string[] = [];
		// The second install's answer is held until the first's has arrived: the first answer comes over the pipe,
		// so a launch that does not await the installs has returned by then, whatever the timing.
		const { promise: firstAnswered, resolve: answerFirst } = Promise.withResolvers<void>();
		const proto = Connection.prototype as unknown as {
			send: (this: Connection, method: string, params?: { path?: string }, ...rest: unknown[]) => Promise<unknown>;
		};
		const send = proto.send;
		proto.send = function (method, params, ...rest) {
			const reply = send.call(this, method, params, ...rest);
			if (method !== "Extensions.loadUnpacked") return reply;
			if (params?.path === first) {
				void reply.finally(() => {
					events.push("installed first");
					answerFirst();
				});
				return reply;
			}
			return Promise.all([reply, firstAnswered]).then(([answer]) => {
				events.push("installed second");
				return answer;
			});
		};
		let browser: Browser | undefined;
		try {
			browser = await puppeteer.launch(await launchOptions(userDataDir, [first, second]));
			events.push("launched");
			const pid = browser.process()?.pid;
			if (pid === undefined) throw new Error("the launched browser has no process");
			// The checks below can see a browser: they find this one before the close and none after.
			expect(await processGroupAlive(pid)).toBe(true);
			const usersBefore = await profileUsers(userDataDir);
			if (usersBefore) expect(usersBefore.length).toBeGreaterThan(0);
			await browser.close();
			expect(await groupLeftAfterClose(pid)).toBe(false);
			const usersAfter = await profileUsers(userDataDir);
			if (usersAfter) expect(usersAfter).toEqual([]);
			expect(events).toEqual(["installed first", "installed second", "launched"]);
		} finally {
			proto.send = send;
			await cleanUpAll([
				() => browser?.close(),
				() => removeWithRetries(first),
				() => removeWithRetries(second),
				() => removeWithRetries(userDataDir),
			]);
		}
	}, 60_000);

	it("rejects and closes the browser when an extension fails to install", async () => {
		const userDataDir = await makeTestProfileDir("omp-launch-extensions-profile-");
		const missing = path.join(userDataDir, "no-such-extension");
		const installing = recordInstallingBrowsers();
		let resolved: Browser | undefined;
		try {
			const outcome = await puppeteer.launch(await launchOptions(userDataDir, [missing])).then(
				browser => {
					resolved = browser;
					return "launched";
				},
				(error: unknown) => error,
			);
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toContain("Extensions.loadUnpacked");
			expect(installing.pids).toHaveLength(1);
			expect(await groupLeftAfterClose(installing.pids[0]!)).toBe(false);
			const users = await profileUsers(userDataDir);
			if (users) expect(users).toEqual([]);
		} finally {
			installing.restore();
			await cleanUpAll([() => resolved?.close(), () => removeWithRetries(userDataDir)]);
		}
	}, 60_000);

	it("keeps the install's error when closing the browser fails too", async () => {
		const userDataDir = await makeTestProfileDir("omp-launch-extensions-profile-");
		const missing = path.join(userDataDir, "no-such-extension");
		const installing = recordInstallingBrowsers();
		const proto = cdpBrowserPrototype();
		const close = proto.close;
		proto.close = async () => {
			throw new Error("CLOSE-FAILED");
		};
		let resolved: Browser | undefined;
		try {
			const outcome = await puppeteer.launch(await launchOptions(userDataDir, [missing])).then(
				browser => {
					resolved = browser;
					return "launched";
				},
				(error: unknown) => error,
			);
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toContain("Extensions.loadUnpacked");
		} finally {
			proto.close = close;
			installing.restore();
			// The failed close left the browser running: close it for real.
			await cleanUpAll([
				...installing.browsers.map(browser => () => browser.close()),
				() => resolved?.close(),
				() => removeWithRetries(userDataDir),
			]);
		}
	}, 60_000);
});
