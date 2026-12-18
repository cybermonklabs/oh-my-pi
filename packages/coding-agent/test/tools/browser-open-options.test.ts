import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it, onTestFinished, spyOn, vi } from "bun:test";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { resolveInitScriptSources } from "@oh-my-pi/pi-coding-agent/tools/browser/open-options";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { DownloadManager } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import {
	buildHeadlessLaunchArgs,
	closeLaunchedBrowser,
	launchHeadlessBrowser,
	removeUserDataDir,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { getTab, releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { closeOwnedPage, WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import { CLAUDE_TRACE_DEBUG_CERT, CLAUDE_TRACE_DEBUG_KEY } from "@oh-my-pi/pi-coding-agent/cli/claude-trace-cli";
import type { Browser, Page } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const tempDirs: string[] = [];

function browserHost(cwd: string = process.cwd(), settings: Record<string, unknown> = {}) {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
	};
	const prelude = createBrowserPrelude(session);
	return (parameters: unknown, signal?: AbortSignal) =>
		prelude.invoke(parameters, { session, toolCallId: `browser-open-options-${crypto.randomUUID()}`, signal });
}

function returnedValue(result: { details?: unknown }): unknown {
	return result.details && typeof result.details === "object" ? Reflect.get(result.details, "value") : undefined;
}

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("browser open options CDP helpers", () => {
	it("adds the per-open launch switches when requested", () => {
		const args = buildHeadlessLaunchArgs(
			{ width: 800, height: 600 },
			{ ignoreHttpsErrors: true, allowFileAccess: true },
		);
		expect(args).toContain("--hide-scrollbars");
		expect(args).toContain("--enable-features=WebMCPTesting,DevToolsWebMCPSupport");
		expect(args).toContain("--ignore-certificate-errors");
		expect(args).toContain("--allow-file-access-from-files");
	});

	it("rejects ignore_https_errors and a downloads folder on the relay before opening a tab", async () => {
		// No relay listens here, so an option refused only after connecting fails differently, and no test reaches a real one.
		const port = await findFreeCdpPort();
		const host = browserHost(process.cwd(), { "browser.relayUrl": `http://127.0.0.1:${port}` });
		for (const option of [{ ignore_https_errors: true }, { downloads: "relay-downloads" }]) {
			const name = `relay-option-${crypto.randomUUID()}`;
			const error = await rejectionOf(host({ action: "open", name, app: { relay: true }, ...option }));
			expect(error).toBeInstanceOf(ToolError);
			expect(error).toMatchObject({
				message: expect.stringContaining(
					"downloads" in option ? "cannot choose where Chrome saves downloads" : "Security domain",
				),
			});
			expect(getTab(name)).toBeUndefined();
		}
	});

	it("omits per-open launch switches unless requested", () => {
		const args = buildHeadlessLaunchArgs({ width: 800, height: 600 });
		expect(args).not.toContain("--allow-file-access-from-files");
		if (!process.env.PUPPETEER_PROXY_IGNORE_CERT_ERRORS) {
			expect(args).not.toContain("--ignore-certificate-errors");
		}
	});

	it("loads existing init-script files and preserves inline source", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-init-test-"));
		tempDirs.push(directory);
		await Bun.write(path.join(directory, "init.js"), "globalThis.fromFile = true;");
		expect(await resolveInitScriptSources(["init.js", "globalThis.inline = true;"], directory)).toEqual([
			"globalThis.fromFile = true;",
			"globalThis.inline = true;",
		]);
	});

	/**
	 * A page that Chrome closes on close call number `landsOn` (every earlier one is dropped; 0: none lands), whose
	 * pending closes all settle once it is gone, as puppeteer's do. `sent(n)` resolves once n closes were sent.
	 */
	function fakeClosablePage(landsOn: number) {
		const gone = Promise.withResolvers<void>();
		const waits = new Map<number, () => void>();
		let calls = 0;
		const page = {
			close: () => {
				if (++calls === landsOn) gone.resolve();
				waits.get(calls)?.();
				return gone.promise;
			},
		};
		const sent = (n: number) => {
			const reached = Promise.withResolvers<void>();
			waits.set(n, reached.resolve);
			return calls >= n ? Promise.resolve() : reached.promise;
		};
		return { page, sent, calls: () => calls };
	}

	it("sends a page's close again until Chrome takes one, also when the page committed before the close", async () => {
		// The commit came during the worker's earlier teardown, so the first close and the next one are dropped and no
		// commit happens during the close.
		const { page, calls } = fakeClosablePage(3);
		expect(await closeOwnedPage(page, { everyMs: 1, forMs: 4_000 })).toBe("closed");
		expect(calls()).toBe(3);
	}, 5_000);

	it("stops sending a page's close once its worker is terminated, and leaves no timer", async () => {
		vi.useFakeTimers();
		try {
			const timers = vi.getTimerCount();
			const { page, sent, calls } = fakeClosablePage(0);
			const terminated = new AbortController();
			const closing = closeOwnedPage(page, { everyMs: 100, forMs: 60_000 }, terminated.signal);
			vi.advanceTimersByTime(100);
			await sent(2);
			terminated.abort();
			expect(await closing).toBe("terminated");
			expect(vi.getTimerCount()).toBe(timers);
			vi.advanceTimersByTime(10_000);
			await Promise.resolve();
			expect(calls()).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("sends no close for a worker terminated before its close starts", async () => {
		// The supervisor can terminate the worker while its close awaits the teardown before the page close.
		const { page, calls } = fakeClosablePage(0);
		const terminated = new AbortController();
		terminated.abort();
		expect(await closeOwnedPage(page, { everyMs: 100, forMs: 60_000 }, terminated.signal)).toBe("terminated");
		expect(calls()).toBe(0);
	});

	it("sends no further close for a worker terminated as a resend falls due", async () => {
		vi.useFakeTimers();
		try {
			const { page, calls } = fakeClosablePage(0);
			const terminated = new AbortController();
			const closing = closeOwnedPage(page, { everyMs: 100, forMs: 60_000 }, terminated.signal);
			// Registered after the close's own timer, so the fake clock fires it right after that timer and before the
			// close resumes. Bun's real timers run the close's continuation in between; the order is kept as a guard.
			setTimeout(() => terminated.abort(), 100);
			vi.advanceTimersByTime(100);
			expect(await closing).toBe("terminated");
			expect(calls()).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	async function fakeDownloads(
		send: (method: string, params: unknown) => Promise<unknown> = async () => undefined,
		perTab = true,
	) {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-download-test-"));
		const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-download-test-"));
		tempDirs.push(directory, elsewhere);
		const listeners = new Map<string, (event: unknown) => void>();
		const session = {
			on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
			off: () => undefined,
			send,
			detach: async () => undefined,
		};
		const browser = { target: () => ({ createCDPSession: async () => session }) } as unknown as Browser;
		const page = { frames: () => [{ _id: "frame" }], browserContext: () => ({}) } as unknown as Page;
		const downloads = new DownloadManager(browser, page, "tab", { perTab, pageEvents: false });
		const complete = async (
			guid: unknown,
			filePath: string | undefined,
			suggestedFilename: unknown = "../../report.txt",
		) => {
			await downloads.enable(directory);
			const waiting = downloads.wait();
			await downloads.arming;
			const started = { guid, url: "https://example.com/", suggestedFilename, frameId: "frame" };
			listeners.get("Browser.downloadWillBegin")!(started);
			listeners.get("Browser.downloadProgress")!({ guid, state: "completed", receivedBytes: 5, filePath });
			return (await waiting).path;
		};
		return { directory, elsewhere, downloads, complete };
	}

	it("moves only a file saved under its download GUID, under the last segment of the suggested name", async () => {
		const { directory, elsewhere, complete } = await fakeDownloads();

		const unrelated = path.join(elsewhere, "notes.txt");
		await Bun.write(unrelated, "notes");
		expect(await complete(crypto.randomUUID(), unrelated)).toBe(unrelated);
		expect(await Bun.file(unrelated).text()).toBe("notes");

		const guid = crypto.randomUUID();
		const saved = path.join(elsewhere, guid);
		await Bun.write(saved, "bytes");
		expect(await complete(guid, saved)).toBe(path.join(directory, "report.txt"));
		expect(await Bun.file(path.join(directory, "report.txt")).text()).toBe("bytes");
		expect(await Bun.file(saved).exists()).toBe(false);
	});

	it("leaves a file in place when the peer names it by a GUID that is not a UUID", async () => {
		const { directory, elsewhere, complete } = await fakeDownloads();
		const key = path.join(elsewhere, "id_ed25519");
		await Bun.write(key, "private key");

		expect(await complete("id_ed25519", key)).toBe(key);
		expect(await Bun.file(key).text()).toBe("private key");
		expect(await Bun.file(path.join(directory, "report.txt")).exists()).toBe(false);
	});

	it("leaves a symlink named by a UUID GUID in place", async () => {
		const { directory, elsewhere, complete } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const link = path.join(elsewhere, guid);
		await Bun.write(path.join(elsewhere, "notes.txt"), "notes");
		await fs.symlink(path.join(elsewhere, "notes.txt"), link);

		expect(await complete(guid, link)).toBe(link);
		expect(await fs.readlink(link)).toBe(path.join(elsewhere, "notes.txt"));
		expect(await Bun.file(path.join(directory, "report.txt")).exists()).toBe(false);
	});

	it("leaves a directory named by a UUID GUID in place", async () => {
		const { directory, elsewhere, complete } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const folder = path.join(elsewhere, guid);
		await Bun.write(path.join(folder, "notes.txt"), "notes");

		expect(await complete(guid, folder)).toBe(folder);
		expect(await Bun.file(path.join(folder, "notes.txt")).text()).toBe("notes");
		expect(await Bun.file(path.join(directory, "report.txt")).exists()).toBe(false);
	});

	it("keeps a directory named like the download when the rename takes the Windows replacement path", async () => {
		const { directory, elsewhere, complete } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const saved = path.join(elsewhere, guid);
		await Bun.write(saved, "bytes");
		await Bun.write(path.join(directory, "report.txt", "notes.txt"), "notes");
		const rename = spyOn(nodeFs.promises, "rename").mockImplementationOnce(async () => {
			throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		});
		try {
			expect(await complete(guid, saved)).toBe(saved);
		} finally {
			rename.mockRestore();
		}
		expect(await Bun.file(path.join(directory, "report.txt", "notes.txt")).text()).toBe("notes");
		expect(await Bun.file(saved).text()).toBe("bytes");
	});

	it("keeps the same-named file when a cross-device move fails to copy", async () => {
		const { directory, elsewhere, complete } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const saved = path.join(elsewhere, guid);
		await Bun.write(saved, "bytes");
		await Bun.write(path.join(directory, "report.txt"), "earlier report");
		const rename = spyOn(nodeFs.promises, "rename").mockImplementationOnce(async () => {
			throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
		});
		const copyFile = spyOn(nodeFs.promises, "copyFile").mockImplementationOnce(async () => {
			throw Object.assign(new Error("i/o error"), { code: "EIO" });
		});
		try {
			expect(await complete(guid, saved)).toBe(saved);
		} finally {
			rename.mockRestore();
			copyFile.mockRestore();
		}
		expect(await Bun.file(path.join(directory, "report.txt")).text()).toBe("earlier report");
		expect(await fs.readdir(directory)).toEqual(["report.txt"]);
	});

	it("reports the moved file when a cross-device move cannot remove the source", async () => {
		const { directory, elsewhere, complete } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const saved = path.join(elsewhere, guid);
		await Bun.write(saved, "bytes");
		await Bun.write(path.join(directory, "report.txt"), "earlier report");
		const rename = spyOn(nodeFs.promises, "rename").mockImplementationOnce(async () => {
			throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
		});
		const unlink = spyOn(nodeFs.promises, "unlink").mockImplementationOnce(async () => {
			throw Object.assign(new Error("permission denied"), { code: "EACCES" });
		});
		try {
			expect(await complete(guid, saved)).toBe(path.join(directory, "report.txt"));
		} finally {
			rename.mockRestore();
			unlink.mockRestore();
		}
		expect(await Bun.file(path.join(directory, "report.txt")).text()).toBe("bytes");
		expect(await fs.readdir(directory)).toEqual(["report.txt"]);
	});

	it("keeps real file names and leaves files in place in a browser the user drives", async () => {
		const behaviors: unknown[] = [];
		const { elsewhere, complete } = await fakeDownloads(async (method, params) => {
			if (method === "Browser.setDownloadBehavior") behaviors.push(params);
		}, false);
		const guid = crypto.randomUUID();
		const saved = path.join(elsewhere, "report.txt");
		await Bun.write(saved, "bytes");

		expect(await complete(guid, saved)).toBe(saved);
		expect(await Bun.file(saved).text()).toBe("bytes");
		expect(behaviors.length).toBeGreaterThan(0);
		for (const params of behaviors) expect(params).toMatchObject({ behavior: "allow" });
	});

	it("reports a download whose suggested name is not a string where Chromium saved it", async () => {
		const { elsewhere, complete } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const saved = path.join(elsewhere, guid);
		await Bun.write(saved, "bytes");

		expect(await complete(guid, saved, null)).toBe(saved);
		expect(await Bun.file(saved).text()).toBe("bytes");
	});

	it("rejects the wait when a completed download cannot be read", async () => {
		const { complete } = await fakeDownloads();

		const error = await rejectionOf(complete(42, undefined));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toStartWith("Download failed: https://example.com/");
	});

	it("rejects a wait whose signal is already aborted without leaving the enable failure unhandled", async () => {
		const { downloads } = await fakeDownloads(async () => {
			throw new Error("setDownloadBehavior failed");
		});
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		expect(await rejectionOf(downloads.wait(controller.signal))).toBe(controller.signal.reason);
		// A second enable runs the same steps, so an enable the wait started has failed by now, inside this test, where
		// Bun fails it if nothing handled the rejection.
		expect(await rejectionOf(downloads.enable())).toBeInstanceOf(Error);
	});

	it("rejects a wait aborted while downloads are being enabled with the caller's reason", async () => {
		const enabling = Promise.withResolvers<void>();
		const { downloads } = await fakeDownloads(() => enabling.promise);
		const controller = new AbortController();
		const waiting = rejectionOf(downloads.wait(controller.signal));
		const reason = new Error("cancelled");
		controller.abort(reason);
		expect(await waiting).toBe(reason);
		enabling.resolve();
	});

	/** A relay tab's downloads: page events on each frame's session, and `OMP.downloadPath` answered by `savedPath`. */
	function fakePageDownloads(savedPath: (guid: string) => Promise<unknown>) {
		const fakeSession = () => {
			const listeners = new Map<string, (event: unknown) => void>();
			return {
				listeners,
				on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
				off: (event: string) => listeners.delete(event),
				send: (_method: string, params: { guid: string }) => savedPath(params.guid),
			};
		};
		const main = { _id: "main", client: fakeSession() };
		const frame = { _id: "frame", client: fakeSession() };
		const frames = [main, frame];
		const pageListeners = new Map<string, () => void>();
		const page = {
			frames: () => frames,
			mainFrame: () => main,
			on: (event: string, listener: () => void) => pageListeners.set(event, listener),
			off: (event: string) => pageListeners.delete(event),
		} as unknown as Page;
		const downloads = new DownloadManager({} as Browser, page, "tab", { perTab: false, pageEvents: true });
		return { downloads, main, frame, frames, pageListeners };
	}

	it("fails the next wait on a relay download whose saved file was not found before any wait", async () => {
		const asked = Promise.withResolvers<void>();
		const { downloads, main } = fakePageDownloads(async () => {
			asked.resolve();
			throw new Error("the omp relay extension in this browser predates download tracking");
		});
		await downloads.start();
		const guid = crypto.randomUUID();
		main.client.listeners.get("Page.downloadWillBegin")!({
			guid,
			url: "https://example.com/r.csv",
			suggestedFilename: "r.csv",
			frameId: "main",
		});
		main.client.listeners.get("Page.downloadProgress")!({ guid, state: "completed", receivedBytes: 5 });
		await asked.promise;
		// Let the lookup's rejection settle before anything waits.
		await Bun.sleep(0);
		const error = await rejectionOf(downloads.wait());
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain("predates download tracking");
		expect(downloads.list()).toEqual([]);
	});

	it("gives waiters relay downloads in the order they ended while a lookup is still out", async () => {
		const saved = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-order-")), "a.csv");
		tempDirs.push(path.dirname(saved));
		await Bun.write(saved, "a");
		const lookup = Promise.withResolvers<unknown>();
		const { downloads, main } = fakePageDownloads(() => lookup.promise);
		await downloads.start();
		const first = downloads.wait();
		const second = rejectionOf(downloads.wait());
		const emit = (event: string, params: object) => main.client.listeners.get(`Page.${event}`)!(params);
		for (const guid of ["a", "b"]) {
			emit("downloadWillBegin", {
				guid,
				url: `https://example.com/${guid}.csv`,
				suggestedFilename: guid,
				frameId: "main",
			});
		}
		emit("downloadProgress", { guid: "a", state: "completed", receivedBytes: 1 });
		emit("downloadProgress", { guid: "b", state: "canceled", receivedBytes: 0 });
		lookup.resolve({ filePath: saved });
		expect((await first).path).toBe(saved);
		expect(String(await second)).toContain("Download canceled: https://example.com/b.csv");
	});

	it("stops hearing a relay frame's session once the frame detaches", async () => {
		const { downloads, frame, frames, pageListeners } = fakePageDownloads(async () => ({}));
		await downloads.start();
		expect([...frame.client.listeners.keys()]).toEqual(["Page.downloadWillBegin", "Page.downloadProgress"]);
		frames.pop();
		pageListeners.get("framedetached")!();
		expect(frame.client.listeners.size).toBe(0);
		await downloads.close();
		expect(pageListeners.size).toBe(0);
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser open options", () => {
	it("applies open and runtime init scripts across navigations", async () => {
		const invoke = browserHost();
		const name = `init-${crypto.randomUUID()}`;
		await invoke({
			action: "open",
			name,
			url: "data:text/html,<title>first</title>",
			init_scripts: ["globalThis.__omp_init = (globalThis.__omp_init || 0) + 1"],
		});
		expect(
			returnedValue(
				await invoke({
					action: "run",
					name,
					code: "return await tab.evaluate(() => globalThis.__omp_init);",
				}),
			),
		).toBe(1);
		expect(
			returnedValue(
				await invoke({
					action: "run",
					name,
					code: "await tab.goto('data:text/html,<title>second</title>'); return await tab.evaluate(() => globalThis.__omp_init);",
				}),
			),
		).toBe(1);
		const added = returnedValue(
			await invoke({
				action: "call",
				name,
				chain: [{ method: "addInitScript", args: ["globalThis.__omp_runtime = 42"] }],
			}),
		) as { id: string };
		expect(typeof added.id).toBe("string");
		expect(
			returnedValue(
				await invoke({
					action: "run",
					name,
					code: "await tab.goto('data:text/html,<title>third</title>'); return await tab.evaluate(() => globalThis.__omp_runtime);",
				}),
			),
		).toBe(42);
		expect(
			returnedValue(await invoke({ action: "call", name, chain: [{ method: "initScripts", args: [] }] })),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: added.id, source: expect.stringContaining("__omp_runtime") }),
			]),
		);
		await invoke({
			action: "call",
			name,
			chain: [{ method: "removeInitScript", args: [added.id] }],
		});
		expect(
			returnedValue(
				await invoke({
					action: "run",
					name,
					code: "await tab.goto('data:text/html,<title>fourth</title>'); return await tab.evaluate(() => globalThis.__omp_runtime);",
				}),
			),
		).toBeUndefined();
	});

	it("overrides navigator and request user agents", async () => {
		const seen = Promise.withResolvers<string>();
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				seen.resolve(request.headers.get("user-agent") ?? "");
				return new Response("<title>ua</title>", { headers: { "content-type": "text/html" } });
			},
		});
		try {
			const invoke = browserHost();
			const name = `ua-${crypto.randomUUID()}`;
			await invoke({ action: "open", name, url: server.url.href, user_agent: "omp-open-options/1.0" });
			expect(
				returnedValue(
					await invoke({
						action: "run",
						name,
						code: "return await tab.evaluate(() => navigator.userAgent);",
					}),
				),
			).toBe("omp-open-options/1.0");
			expect(await seen.promise).toBe("omp-open-options/1.0");
		} finally {
			server.stop(true);
		}
	});

	it("accepts an untrusted certificate for the tab's lifetime, across a worker recycle, and checks it again once the tab closes", async () => {
		const serveUntrusted = () =>
			Bun.serve({
				port: 0,
				tls: { cert: CLAUDE_TRACE_DEBUG_CERT, key: CLAUDE_TRACE_DEBUG_KEY },
				fetch: () => new Response("<title>untrusted</title>", { headers: { "content-type": "text/html" } }),
			});
		const server = serveUntrusted();
		// Fresh origins after the recycle and after close: Chromium reuses an accepted connection to an origin.
		const recycled = serveUntrusted();
		const later = serveUntrusted();
		// Launched without --ignore-certificate-errors and attached over app.cdp_url, as the shared
		// browser is: only the tab's CDP override can accept the certificate.
		const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({ headless: true });
		try {
			const [page] = await browser.pages();
			if (!page) throw new Error("Expected the launched browser to expose a page");
			const invoke = browserHost();
			const name = `tls-${crypto.randomUUID()}`;
			await invoke({
				action: "open",
				name,
				url: server.url.href,
				app: { cdp_url: `http://${new URL(wsEndpoint).host}` },
				ignore_https_errors: true,
			});
			expect(
				returnedValue(
					await invoke({
						action: "run",
						name,
						code: "await tab.reload(); return await tab.title();",
					}),
				),
			).toBe("untrusted");
			const opened = getTab(name);
			const worker = opened?.backend === "worker" ? opened.worker : undefined;
			// A worker that exits on its own is recycled: the tab is reattached to a new worker on the same page. The
			// rejection's stack never touches the run's source, so the run guard leaves it to end the worker.
			const endWorker = `const err = new Error("library-internal");
err.stack = "Error: library-internal\\n    at #onFileChooser (puppeteer/Page.js:1:1)";
Promise.reject(err);
await Promise.withResolvers().promise;`;
			expect(await rejectionOf(invoke({ action: "run", name, code: endWorker }))).toMatchObject({
				message: expect.stringContaining("the tab is being reattached"),
			});
			const tab = getTab(name);
			if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
			expect(await tab.workerRecovery).toBe(true);
			expect(tab.worker).not.toBe(worker);
			expect(
				returnedValue(
					await invoke({
						action: "run",
						name,
						code: `await tab.goto(${JSON.stringify(recycled.url.href)}); return await tab.title();`,
					}),
				),
			).toBe("untrusted");
			await invoke({ action: "close", name });
			// The borrowed page outlives the tab; its certificate checks come back with the override released.
			expect(await rejectionOf(page.goto(later.url.href))).toMatchObject({
				message: expect.stringContaining("net::ERR_CERT_AUTHORITY_INVALID"),
			});
		} finally {
			server.stop(true);
			recycled.stop(true);
			later.stop(true);
			await closeLaunchedBrowser(browser);
			if (userDataDir) await removeUserDataDir(userDataDir);
		}
	}, 30_000);

	it("closes the tab its open created when the navigation fails outright, but keeps a reused one", async () => {
		const refused = Bun.serve({ port: 0, fetch: () => new Response("") });
		const url = refused.url.href;
		refused.stop(true);
		const invoke = browserHost();
		const tabNames = async () =>
			(returnedValue(await invoke({ action: "tabs" })) as Array<{ name: string }>).map(tab => tab.name);
		const name = `refused-${crypto.randomUUID()}`;
		const keptNote = `browser.tab(${JSON.stringify(name)})`;

		const fresh = await rejectionOf(invoke({ action: "open", name, url }));
		expect(fresh).toMatchObject({ message: expect.stringContaining("net::ERR_CONNECTION_REFUSED") });
		expect(fresh).not.toMatchObject({ message: expect.stringContaining(keptNote) });
		expect(getTab(name)).toBeUndefined();
		expect(await tabNames()).not.toContain(name);

		await invoke({ action: "open", name, url: "data:text/html,<title>kept</title>" });
		expect(await rejectionOf(invoke({ action: "open", name, url }))).toMatchObject({
			message: expect.stringContaining(keptNote),
		});
		expect(getTab(name)?.state).toBe("alive");
		expect(await tabNames()).toContain(name);
	});

	it("closes the tab its open created when the open is cancelled during navigation", async () => {
		const requested = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			// Bun cuts a request idle for 10 s itself (ECONNRESET), which would end the navigation on a slow host.
			idleTimeout: 0,
			async fetch(request) {
				// Only the page's own request shows that Chrome started navigating.
				if (new URL(request.url).pathname !== "/") return new Response("", { status: 404 });
				requested.resolve();
				// Held until the test ends, so the cancel and the reopen below run before the server answers:
				// neither may wait for the document.
				await answer.promise;
				return new Response("<title>late</title>", { headers: { "content-type": "text/html" } });
			},
		});
		// Bun does not cancel a test body that timed out: after each await, the body returns once the cleanup below
		// has run, and the cleanup aborts a reopen still pending.
		let finished = false;
		// A reopen the cleanup aborted fails only because the test ended.
		const unlessFinished = (error: unknown): undefined => {
			if (!finished) throw error;
			return undefined;
		};
		const reopening = new AbortController();
		// Also when the test times out, where a finally would not run: release the held request and stop the listener.
		onTestFinished(async () => {
			finished = true;
			reopening.abort();
			answer.resolve();
			await server.stop(true);
		});
		const invoke = browserHost();
		const name = `cancelled-${crypto.randomUUID()}`;
		const controller = new AbortController();
		const open = rejectionOf(invoke({ action: "open", name, url: server.url.href }, controller.signal));
		await requested.promise;
		if (finished) return;
		const cancelled = getTab(name);
		expect(cancelled?.state).toBe("alive");
		controller.abort();
		const cancelledOpen = await open;
		if (finished) return;
		expect(cancelledOpen).toBeInstanceOf(ToolAbortError);
		// Opens of one name run in order, so this one starts after the
		// cancelled open finished unwinding, and finds no tab to reuse.
		const reopened = await invoke({ action: "open", name }, reopening.signal).catch(unlessFinished);
		if (finished || reopened === undefined) return;
		expect(reopened.content).toEqual([expect.objectContaining({ text: expect.stringMatching(/^Opened tab /) })]);
		expect(getTab(name)).not.toBe(cancelled);
	}, 20_000);

	it("saves each tab's downloads into its own downloads directory, also after another tab closes", async () => {
		let served = 0;
		const gateReached = Promise.withResolvers<void>();
		const gateOpened = Promise.withResolvers<void>();
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const tab = url.searchParams.get("tab");
				if (url.pathname === "/gate") {
					gateReached.resolve();
					await gateOpened.promise;
					return new Response("open");
				}
				if (url.pathname === "/file") {
					return new Response(`tab ${tab}, download ${++served}\n`, {
						headers: {
							"content-type": "application/octet-stream",
							"content-disposition": 'attachment; filename="fixture.bin"',
						},
					});
				}
				return new Response(`<a id="download" href="/file?tab=${tab}">download</a>`, {
					headers: { "content-type": "text/html" },
				});
			},
		});
		const first = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-download-test-"));
		const second = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-download-test-"));
		tempDirs.push(first, second);
		try {
			const invoke = browserHost();
			const download = async (name: string, beforeClick = "") =>
				returnedValue(
					await invoke({
						action: "run",
						name,
						code: [
							"const pending = tab.waitForDownload({ timeout: 5000 });",
							beforeClick,
							"await tab.evaluate(() => document.querySelector('#download').click());",
							"return await pending;",
						].join("\n"),
					}),
				) as { path: string };
			const firstTab = `download-${crypto.randomUUID()}`;
			const secondTab = `download-${crypto.randomUUID()}`;
			await invoke({ action: "open", name: firstTab, url: `${server.url.href}?tab=first`, downloads: first });

			// `tab.title()` waits until the first tab's wait has pointed the browser's download folder at its own; the
			// second tab then opens and points it at its own before the first tab's download starts.
			const gate = JSON.stringify(`${server.url.href}gate`);
			const firstDownload = download(firstTab, `await tab.title(); await fetch(${gate});`);
			await gateReached.promise;
			await invoke({ action: "open", name: secondTab, url: `${server.url.href}?tab=second`, downloads: second });
			gateOpened.resolve();
			expect((await firstDownload).path).toBe(path.join(first, "fixture.bin"));
			expect(await Bun.file(path.join(first, "fixture.bin")).text()).toBe("tab first, download 1\n");
			expect(await fs.readdir(second)).toEqual([]);

			expect((await download(secondTab)).path).toBe(path.join(second, "fixture.bin"));
			expect(await Bun.file(path.join(second, "fixture.bin")).text()).toBe("tab second, download 2\n");

			await invoke({ action: "close", name: secondTab });
			expect((await download(firstTab)).path).toBe(path.join(first, "fixture.bin"));
			expect(await Bun.file(path.join(first, "fixture.bin")).text()).toBe("tab first, download 3\n");
		} finally {
			gateOpened.resolve();
			server.stop(true);
		}
	}, 20_000);

	it("saves a download started inside the tab's iframe into the tab's downloads directory", async () => {
		const payload = new TextEncoder().encode("download payload\n");
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				const { pathname } = new URL(request.url);
				if (pathname === "/file") {
					return new Response(payload, {
						headers: {
							"content-type": "application/octet-stream",
							"content-disposition": 'attachment; filename="fixture.bin"',
						},
					});
				}
				const body =
					pathname === "/frame" ? '<a id="download" href="/file">download</a>' : '<iframe src="/frame"></iframe>';
				return new Response(body, { headers: { "content-type": "text/html" } });
			},
		});
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-download-test-"));
		tempDirs.push(directory);
		try {
			const invoke = browserHost();
			const name = `download-${crypto.randomUUID()}`;
			await invoke({ action: "open", name, url: server.url.href, wait_until: "load", downloads: directory });
			const download = returnedValue(
				await invoke({
					action: "run",
					name,
					code: [
						"const pending = tab.waitForDownload({ timeout: 3000 });",
						"await tab.evaluate(() => document.querySelector('iframe').contentDocument.querySelector('#download').click());",
						"return await pending;",
					].join("\n"),
				}),
			) as { path: string };
			expect(download.path).toBe(path.join(directory, "fixture.bin"));
			expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
		} finally {
			server.stop(true);
		}
	});

	it("waits for a completed download and records its bytes", async () => {
		const payload = new TextEncoder().encode("download payload\n");
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				if (new URL(request.url).pathname === "/file") {
					return new Response(payload, {
						headers: {
							"content-type": "application/octet-stream",
							"content-disposition": 'attachment; filename="fixture.bin"',
						},
					});
				}
				return new Response('<a id="download" href="/file">download</a>', {
					headers: { "content-type": "text/html" },
				});
			},
		});
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-download-test-"));
		tempDirs.push(directory);
		try {
			const invoke = browserHost();
			const name = `download-${crypto.randomUUID()}`;
			await invoke({ action: "open", name, url: server.url.href, downloads: directory });
			const download = returnedValue(
				await invoke({
					action: "run",
					name,
					code: [
						"const pending = tab.waitForDownload({ timeout: 5000 });",
						"await tab.evaluate(() => document.querySelector('#download').click());",
						"return await pending;",
					].join("\n"),
				}),
			) as { path: string; suggestedFilename: string; url: string; bytes: number };
			expect(download.path).toBe(path.join(directory, "fixture.bin"));
			expect(download.suggestedFilename).toBe("fixture.bin");
			expect(download.url).toBe(`${server.url.href}file`);
			expect(download.bytes).toBe(payload.byteLength);
			expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
			expect(
				returnedValue(await invoke({ action: "call", name, chain: [{ method: "downloads", args: [] }] })),
			).toEqual([download]);
		} finally {
			server.stop(true);
		}
	});

	it("tracks a download started right after waitForDownload on a tab opened without a downloads directory", async () => {
		const payload = new TextEncoder().encode("download payload\n");
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				if (new URL(request.url).pathname === "/file") {
					return new Response(payload, {
						headers: {
							"content-type": "application/octet-stream",
							"content-disposition": 'attachment; filename="fixture.bin"',
						},
					});
				}
				return new Response('<a id="download" href="/file">download</a>', {
					headers: { "content-type": "text/html" },
				});
			},
		});
		try {
			const invoke = browserHost();
			const name = `download-${crypto.randomUUID()}`;
			await invoke({ action: "open", name, url: server.url.href });
			const download = returnedValue(
				await invoke({
					action: "run",
					name,
					code: [
						"const pending = tab.waitForDownload({ timeout: 3000 });",
						"await tab.evaluate(() => document.querySelector('#download').click());",
						"return await pending;",
					].join("\n"),
				}),
			) as { path: string; bytes: number };
			tempDirs.push(path.dirname(download.path));
			expect(path.dirname(download.path)).toStartWith(path.join(os.tmpdir(), "omp-downloads-"));
			expect(download.bytes).toBe(payload.byteLength);
			expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
		} finally {
			server.stop(true);
		}
	});

	it("answers a click beside a direct waitForDownload with a run that downloads the file", async () => {
		const invoke = browserHost();
		const name = `download-busy-${crypto.randomUUID()}`;
		const link = '<a id="export" href="data:text/plain,export payload" download="export.txt">export</a>';
		await invoke({ action: "open", name, url: `data:text/html,${encodeURIComponent(link)}` });
		const tab = getTab(name);
		if (!tab) throw new Error("Expected the opened tab");
		// The wait holds the tab a few host awaits after its call starts.
		const holding = Promise.withResolvers<void>();
		const register = tab.pending.set.bind(tab.pending);
		const registered = spyOn(tab.pending, "set").mockImplementation((id, run) => {
			holding.resolve();
			return register(id, run);
		});
		const stopWaiting = new AbortController();
		let refused: unknown;
		try {
			const waiting = invoke(
				{ action: "call", name, chain: [{ method: "waitForDownload", args: [] }] },
				stopWaiting.signal,
			).catch(() => undefined);
			await holding.promise;
			registered.mockRestore();
			refused = await rejectionOf(invoke({ action: "call", name, chain: [{ method: "click", args: ["#export"] }] }));
			stopWaiting.abort();
			await waiting;
		} finally {
			registered.mockRestore();
		}
		// The refusal's own run, as an agent would paste it.
		const code = /tab\.run\("(.+)"\)$/.exec(refused instanceof Error ? refused.message : "")?.[1];
		if (!code) throw new Error(`Expected a tab.run to paste in: ${String(refused)}`);
		const download = returnedValue(await invoke({ action: "run", name, code })) as { path: string };
		tempDirs.push(path.dirname(download.path));
		expect(await Bun.file(download.path).text()).toBe("export payload");
	});
});

/** Run every cleanup step, also after one fails, and report every step's error. */
async function runEachCleanupStep(steps: Array<() => unknown>): Promise<void> {
	const errors: unknown[] = [];
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, "Several cleanup steps failed");
}

describe.skipIf(!CHROMIUM_AVAILABLE)("tab worker close", () => {
	it("stops resending its page's close when the worker is terminated before Chrome confirms the close", async () => {
		// Bun does not cancel a test body that timed out: after each await, the body checks this flag, which the
		// cleanup below sets, and disposes what it just acquired instead of going on.
		let finished = false;
		// A step the cleanup cut short (it closed the browser under the step) fails only because the test ended.
		const unlessFinished = (error: unknown): undefined => {
			if (!finished) throw error;
			return undefined;
		};
		// What the cleanup below must end; set as each piece starts.
		const started: {
			launched?: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
			proxy?: { stop(closeActiveConnections?: boolean): Promise<void> };
			core?: WorkerCore;
		} = {};
		// Registered before anything starts, and run by Bun also when the test times out, where a finally would not
		// run. Every step is tried even when an earlier one fails. The hook has its own 30 s limit, apart from the
		// test's 30 s, so a timed-out test can take 60 s in all. The limit is explicit because the steps can take
		// longer than Bun's 5 s default (closing the browser alone can take 5 s and a 2.5 s kill); it also replaces
		// bun test --timeout for this hook (120 s in CI).
		onTestFinished(async () => {
			finished = true;
			vi.useRealTimers();
			await runEachCleanupStep([
				() => started.core?.terminate(),
				() => started.proxy?.stop(true),
				() => started.launched && closeLaunchedBrowser(started.launched.browser),
				() => started.launched?.userDataDir && removeUserDataDir(started.launched.userDataDir),
			]);
		}, 30_000);
		const launched = await launchHeadlessBrowser({ headless: true }).catch(unlessFinished);
		if (finished || launched === undefined) {
			// The launch settled after the test ended: close what it started.
			if (launched) {
				await closeLaunchedBrowser(launched.browser);
				if (launched.userDataDir) await removeUserDataDir(launched.userDataDir);
			}
			return;
		}
		started.launched = launched;
		const { browser, wsEndpoint } = launched;
		// Between the worker and Chrome: answers each Target.closeTarget itself and drops it, so the page stays open and
		// the worker's close is never confirmed, as when Chrome drops a close during a commit.
		let closes = 0;
		const closeWaits = new Map<number, () => void>();
		const closeSent = (n: number) => {
			const reached = Promise.withResolvers<void>();
			closeWaits.set(n, reached.resolve);
			return closes >= n ? Promise.resolve() : reached.promise;
		};
		const server = Bun.serve<{ upstream?: WebSocket; held: string[] }>({
			// Only this test may reach the browser through the proxy.
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request, server) =>
				server.upgrade(request, { data: { held: [] } }) ? undefined : new Response("", { status: 400 }),
			websocket: {
				open(ws) {
					const upstream = new WebSocket(wsEndpoint);
					upstream.onopen = () => {
						for (const frame of ws.data.held.splice(0)) upstream.send(frame);
					};
					upstream.onmessage = event => ws.send(String(event.data));
					upstream.onclose = () => ws.close();
					ws.data.upstream = upstream;
				},
				message(ws, frame) {
					const text = String(frame);
					const message = JSON.parse(text) as { id: number; method?: string; sessionId?: string };
					if (message.method === "Target.closeTarget") {
						ws.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result: { success: true } }));
						closeWaits.get(++closes)?.();
						return;
					}
					const upstream = ws.data.upstream;
					if (upstream?.readyState === WebSocket.OPEN) upstream.send(text);
					else ws.data.held.push(text);
				},
				close(ws) {
					ws.data.upstream?.close();
				},
			},
		});
		started.proxy = server;
		const proxyPort = server.port;
		const opened = await browser.newPage().catch(unlessFinished);
		// The cleanup closed the browser, and with it this page.
		if (finished || opened === undefined) return;
		const target = opened.target();
		if (!("_targetId" in target) || typeof target._targetId !== "string") throw new Error("Missing target ID");
		const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-close-upload-test-")).catch(unlessFinished);
		if (finished || uploadDir === undefined) {
			// Made after the test ended, perhaps after the file's afterAll swept tempDirs: remove it here.
			if (uploadDir) await fs.rm(uploadDir, { recursive: true, force: true });
			return;
		}
		tempDirs.push(uploadDir);
		const ready = Promise.withResolvers<WorkerOutbound>();
		const closed = Promise.withResolvers<void>();
		// How the worker's page close ended, as the worker reports it when the close is not confirmed.
		const closeOutcomes: unknown[] = [];
		let receive!: (message: WorkerInbound) => void;
		const core = new WorkerCore(
			{
				send(message) {
					if (message.type === "ready" || message.type === "init-failed") ready.resolve(message);
					if (message.type === "log" && message.meta && "outcome" in message.meta)
						closeOutcomes.push(message.meta.outcome);
					if (message.type === "closed") closed.resolve();
				},
				onMessage(handler) {
					receive = handler;
					return () => {};
				},
				close() {},
			},
			false,
		);
		started.core = core;
		receive({
			type: "init",
			payload: {
				mode: "attach",
				browserWSEndpoint: `ws://127.0.0.1:${proxyPort}/`,
				safeDir: getPuppeteerDir(),
				uploadDir,
				page: { kind: "owned", targetId: target._targetId },
			},
		});
		const readiness = await ready.promise;
		// The cleanup ended the core, so a stalled init reports a failure the test has already timed out on.
		if (finished) return;
		expect(readiness.type).toBe("ready");
		vi.useFakeTimers();
		try {
			receive({ type: "close" });
			await closeSent(1);
			vi.advanceTimersByTime(100);
			await closeSent(2);
			// The supervisor ends a worker whose close it waited on for its grace. The termination ends the resend;
			// without it, only the disconnect that follows would fail the pending close.
			core.terminate();
			await closed.promise;
			expect(closeOutcomes).toEqual(["terminated"]);
			vi.advanceTimersByTime(10_000);
			expect(closes).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	}, 30_000);
});
