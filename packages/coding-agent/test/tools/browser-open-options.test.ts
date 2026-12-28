import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, mock, onTestFinished, spyOn, vi } from "bun:test";
import { CLAUDE_TRACE_DEBUG_CERT, CLAUDE_TRACE_DEBUG_KEY } from "@oh-my-pi/pi-coding-agent/cli/claude-trace-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import {
	DownloadManager,
	type DownloadPlacement,
	fetchFileFromPage,
	responseFilename,
} from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import {
	buildHeadlessLaunchArgs,
	closeLaunchedBrowser,
	launchHeadlessBrowser,
	removeUserDataDir,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { resolveInitScriptSources } from "@oh-my-pi/pi-coding-agent/tools/browser/open-options";
import { getTab, releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { closeOwnedPage, WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolAbortError, ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import type { Browser, Page } from "puppeteer-core";
import { chromiumWithDepartedClient, targetIdOf } from "../helpers/departed-browser-target";
import { rejectionMessage, rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const tempDirs: string[] = [];

async function tempDir(prefix = "omp-browser-download-test-"): Promise<string> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(directory);
	return directory;
}

function browserHost(settings: Record<string, unknown> = {}) {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
	};
	const prelude = createBrowserPrelude(session);
	/** What the calls printed beside their results. */
	const printed: string[] = [];
	const invoke = (parameters: unknown, signal?: AbortSignal) =>
		prelude.invoke(parameters, {
			session,
			toolCallId: `browser-open-options-${crypto.randomUUID()}`,
			signal,
			print: text => printed.push(text),
		});
	const run = async (name: string, code: string) => returnedValue(await invoke({ action: "run", name, code }));
	const call = async (name: string, method: string, ...args: unknown[]) =>
		returnedValue(await invoke({ action: "call", name, chain: [{ method, args }] }));
	const open = async (parameters: Record<string, unknown>) => {
		const result = await invoke({ action: "open", ...parameters });
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	};
	return { invoke, run, call, open, printed };
}

function returnedValue(result: { details?: unknown }): unknown {
	return result.details && typeof result.details === "object" ? Reflect.get(result.details, "value") : undefined;
}

function failOnce(method: "rename" | "copyFile" | "unlink", code: string) {
	spyOn(nodeFs.promises, method).mockImplementationOnce(async () => {
		throw Object.assign(new Error(code), { code });
	});
}

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("browser open options CDP helpers", () => {
	const platform = process.platform;
	afterEach(() => {
		mock.restore();
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
	});

	it("builds launch switches: file access always, certificate errors on request, off-screen only for Windows headless", () => {
		const vp = { width: 800, height: 600 };
		const insecure = buildHeadlessLaunchArgs(vp, { insecure: true });
		expect(insecure).toEqual(
			expect.arrayContaining(["--hide-scrollbars", "--ignore-certificate-errors", "--allow-file-access-from-files"]),
		);
		const plain = buildHeadlessLaunchArgs(vp);
		expect(plain).toContain("--allow-file-access-from-files");
		if (!process.env.PUPPETEER_PROXY_IGNORE_CERT_ERRORS) expect(plain).not.toContain("--ignore-certificate-errors");
		const offscreen = "--window-position=-10000,-10000";
		expect(buildHeadlessLaunchArgs(vp, { headless: true, platform: "win32" })).toContain(offscreen);
		for (const [headless, os] of [
			[false, "win32"],
			[true, "linux"],
			[true, "darwin"],
		] as const) {
			expect(buildHeadlessLaunchArgs(vp, { headless, platform: os })).not.toContain(offscreen);
		}
	});

	it("enables the Chrome feature that gives a page document.modelContext, not only the testing one", () => {
		// Chrome exposes WebMCP behind its own `WebMCP` feature; `WebMCPTesting` only implied it up to
		// Chrome 156 (runtime_enabled_features.json5: WebMCP implied_by WebMCPTesting), and Chrome 157
		// and newer dropped that implication, so a browser started with the testing feature alone gets
		// no `document.modelContext`. `WebMCPTesting` stays for Chrome 156 and older.
		const features = buildHeadlessLaunchArgs({ width: 800, height: 600 }).flatMap(arg =>
			arg.startsWith("--enable-features=") ? arg.slice("--enable-features=".length).split(",") : [],
		);
		expect(features).toContain("WebMCP");
		expect(features).toContain("WebMCPTesting");
		expect(features).toContain("DevToolsWebMCPSupport");
	});

	it("rejects insecure and a downloads folder on the relay before opening a tab", async () => {
		// No relay listens here, so an option refused only after connecting fails differently, and no test reaches a real one.
		const port = await findFreeCdpPort();
		const { invoke } = browserHost({ "browser.relayUrl": `http://127.0.0.1:${port}` });
		for (const option of [{ insecure: true }, { downloads: "relay-downloads" }]) {
			const name = `relay-option-${crypto.randomUUID()}`;
			const error = await rejectionOf(invoke({ action: "open", name, app: "relay", ...option }));
			expect(error).toBeInstanceOf(ToolError);
			expect(error).toMatchObject({
				message: expect.stringContaining(
					"downloads" in option ? "cannot point a tab's downloads at a folder" : "Security domain",
				),
			});
			expect(getTab(name)).toBeUndefined();
		}
	});

	it("loads existing init-script files and preserves inline source", async () => {
		const directory = await tempDir("omp-browser-init-test-");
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
		version = { product: "Chrome/158.0.0.0", userAgent: "Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36" },
	) {
		const directory = await tempDir();
		const elsewhere = await tempDir();
		const listeners = new Map<string, (event: unknown) => void>();
		const session = {
			on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
			off: () => undefined,
			send,
			detach: async () => undefined,
		};
		// The root connection names its own browser target; downloads are heard on a session attached to it.
		const browser = {
			_connection: {
				send: async (method: string) =>
					method === "Browser.getVersion"
						? version
						: { targetInfo: { targetId: "own-browser-target", type: "browser" } },
				createSession: async () => session,
			},
		} as unknown as Browser;
		const page = {
			frames: () => [{ _id: "frame" }],
			browserContext: () => ({}),
			off: () => undefined,
		} as unknown as Page;
		const notices: string[] = [];
		const downloads = new DownloadManager(browser, page, "tab", {
			perTab,
			relay: false,
			notice: text => notices.push(text) > 0,
		});
		const begin = (guid: unknown, suggestedFilename: unknown, url = "https://example.com/") =>
			listeners.get("Browser.downloadWillBegin")!({
				guid,
				url,
				suggestedFilename,
				frameId: "frame",
			});
		const end = (guid: unknown, state: "completed" | "canceled", filePath?: string) =>
			listeners.get("Browser.downloadProgress")!({
				guid,
				state,
				receivedBytes: state === "completed" ? 5 : 0,
				filePath,
			});
		const complete = async (
			guid: unknown,
			filePath: string | undefined,
			suggestedFilename: unknown = "../../report.txt",
			placement: DownloadPlacement = {},
		) => {
			await downloads.enable(directory);
			const waiting = downloads.wait(placement);
			await downloads.arming;
			begin(guid, suggestedFilename);
			end(guid, "completed", filePath);
			return (await waiting).path;
		};
		/** A file Chromium saved under a UUID download GUID. */
		const guidFile = async (content = "bytes") => {
			const guid = crypto.randomUUID();
			const saved = path.join(elsewhere, guid);
			await Bun.write(saved, content);
			return { guid, saved };
		};
		const report = path.join(directory, "report.txt");
		/** Where Chromium saves for a tab whose folder the user named. */
		const hidden = path.join(directory, ".omp-downloads-tab");
		return { directory, elsewhere, hidden, downloads, notices, begin, end, complete, guidFile, report };
	}

	it("names a fetched file after its Content-Disposition, else its URL, as a plain file name", () => {
		expect(responseFilename(`attachment; filename*=UTF-8''hesap%20hareketleri.xls; filename="x.xls"`, "")).toBe(
			"hesap hareketleri.xls",
		);
		expect(responseFilename('inline; filename="ekstre \\"mart\\".pdf"', "")).toBe('ekstre "mart".pdf');
		expect(responseFilename("attachment; filename=../../etc/passwd", "")).toBe("passwd");
		expect(responseFilename(null, "https://bank.example/files/statement%201.pdf?id=3")).toBe("statement 1.pdf");
		expect(responseFilename("attachment", "https://bank.example/")).toBe("download");
	});

	it("moves only a file saved under its download GUID, under the last segment of the suggested name", async () => {
		const { elsewhere, complete, guidFile, report } = await fakeDownloads();
		const unrelated = path.join(elsewhere, "notes.txt");
		await Bun.write(unrelated, "notes");
		expect(await complete(crypto.randomUUID(), unrelated)).toBe(unrelated);
		expect(await Bun.file(unrelated).text()).toBe("notes");

		const { guid, saved } = await guidFile();
		expect(await complete(guid, saved)).toBe(report);
		expect(await Bun.file(report).text()).toBe("bytes");
		expect(await Bun.file(saved).exists()).toBe(false);
	});

	it("leaves a non-UUID-named file and a UUID-named symlink in place", async () => {
		const { elsewhere, complete, report } = await fakeDownloads();
		const key = path.join(elsewhere, "id_ed25519");
		await Bun.write(key, "private key");
		expect(await complete("id_ed25519", key)).toBe(key);
		expect(await Bun.file(key).text()).toBe("private key");

		const guid = crypto.randomUUID();
		const link = path.join(elsewhere, guid);
		await fs.symlink(key, link);
		expect(await complete(guid, link)).toBe(link);
		expect(await fs.readlink(link)).toBe(key);
		expect(await Bun.file(report).exists()).toBe(false);
	});

	it("leaves a directory named by a UUID GUID in place and fails the wait, since no file was saved", async () => {
		const { elsewhere, complete, report } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const folder = path.join(elsewhere, guid);
		await Bun.write(path.join(folder, "notes.txt"), "notes");

		const error = await rejectionOf(complete(guid, folder));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(`no file is at ${folder} on this machine`);
		expect(await Bun.file(path.join(folder, "notes.txt")).text()).toBe("notes");
		expect(await Bun.file(report).exists()).toBe(false);
	});

	// The wait gives Chromium's rename into place about a second before it fails.
	it("fails the wait on a completed download whose file is not on this machine, as a remote browser's is", async () => {
		const { directory, elsewhere, downloads, complete } = await fakeDownloads(async () => undefined, false);
		const remote = path.join(elsewhere, "report.txt");
		const error = await rejectionOf(complete(crypto.randomUUID(), remote));
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(`no file is at ${remote} on this machine`);
		expect(downloads.list()).toEqual([]);
		expect(await fs.readdir(directory)).toEqual([]);
	});

	it("keeps a directory named like the download when the rename takes the Windows replacement path", async () => {
		const { complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		await Bun.write(path.join(report, "notes.txt"), "notes");
		failOnce("rename", "EPERM");
		const free = path.join(path.dirname(report), "report (1).txt");
		expect(await complete(guid, saved)).toBe(free);
		expect(await Bun.file(path.join(report, "notes.txt")).text()).toBe("notes");
		expect(await Bun.file(free).text()).toBe("bytes");
	});

	it("publishes under the suggested name after a transient Windows share lock", async () => {
		const { complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile("download bytes");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		failOnce("rename", "EBUSY");
		expect(await complete(guid, saved)).toBe(report);
		expect(await Bun.file(report).text()).toBe("download bytes");
		expect(await Bun.file(saved).exists()).toBe(false);
	});

	it.each([
		{ failing: "copyFile", code: "EIO", published: false },
		{ failing: "unlink", code: "EACCES", published: true },
	] as const)("cross-device move whose $failing fails", async ({ failing, code, published }) => {
		const { directory, complete, guidFile, report } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		await Bun.write(report, "earlier report");
		const free = path.join(directory, "report (1).txt");
		failOnce("rename", "EXDEV");
		failOnce(failing, code);
		expect(await complete(guid, saved)).toBe(published ? free : saved);
		expect(await Bun.file(report).text()).toBe("earlier report");
		expect((await fs.readdir(directory)).sort()).toEqual(
			published ? ["report (1).txt", "report.txt"] : ["report.txt"],
		);
	});

	it("leaves Chrome's folder alone in a connected browser with a window, and moves only the tab's file", async () => {
		const behaviors: unknown[] = [];
		const { directory, elsewhere, downloads, begin, complete, report } = await fakeDownloads(
			async (method, params) => {
				if (method === "Browser.setDownloadBehavior") behaviors.push(params);
			},
			false,
		);
		// Chrome writes the file once omp listens, however long that took.
		await downloads.enable(directory);
		const saved = path.join(elsewhere, "report.txt");
		await Bun.write(saved, "bytes");

		expect(await complete(crypto.randomUUID(), saved)).toBe(report);
		expect(await Bun.file(report).text()).toBe("bytes");
		expect(behaviors.length).toBeGreaterThan(0);
		for (const params of behaviors) expect(params).toEqual({ behavior: "default", eventsEnabled: true });
		// Its user finds a running download where Chrome shows it.
		begin(crypto.randomUUID(), "report.txt");
		expect(await downloads.close()).toBeUndefined();
	});

	it.each([
		{ browser: "headless Chrome", product: "Chrome/158.0.0.0", userAgent: "Mozilla/5.0 HeadlessChrome/158.0.0.0" },
		{ browser: "headless shell with an agent of its own", product: "HeadlessChrome/158.0.0.0", userAgent: "mine" },
	])("saves under GUIDs in the tab's folder in a connected $browser", async version => {
		const behaviors: unknown[] = [];
		const { complete, guidFile, report } = await fakeDownloads(
			async (method, params) => {
				if (method === "Browser.setDownloadBehavior") behaviors.push(params);
			},
			false,
			version,
		);
		const { guid, saved } = await guidFile();
		expect(await complete(guid, saved)).toBe(report);
		expect(behaviors.length).toBeGreaterThan(0);
		for (const params of behaviors) expect(params).toMatchObject({ behavior: "allowAndName" });
	});

	it("leaves a download where Chrome saved it in a connected tab without a folder, and says why its name differs", async () => {
		const { elsewhere, downloads, begin, end, notices } = await fakeDownloads(async () => undefined, false);
		const saved = path.join(elsewhere, "report (1).txt");
		await Bun.write(saved, "bytes");
		const guid = crypto.randomUUID();
		const waiting = downloads.wait();
		await downloads.arming;
		begin(guid, "report.txt");
		end(guid, "completed", saved);
		expect(await waiting).toMatchObject({ path: saved, filename: "report (1).txt" });
		expect(await Bun.file(saved).text()).toBe("bytes");
		expect(notices).toEqual([`report.txt was already in ${elsewhere}, so this download is report (1).txt.`]);
	});

	it("gives a download the next free name when its own is taken, and says so", async () => {
		const { directory, complete, guidFile, report, notices } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		const link = path.join(directory, "report (1).txt");
		await Bun.write(report, "the user's own");
		await fs.symlink(path.join(directory, "nowhere"), link);
		const free = path.join(directory, "report (2).txt");
		expect(await complete(guid, saved)).toBe(free);
		expect(await Bun.file(free).text()).toBe("bytes");
		expect(await Bun.file(report).text()).toBe("the user's own");
		expect(await fs.readlink(link)).toBe(path.join(directory, "nowhere"));
		expect(notices).toEqual([`report.txt was already in ${directory}, so this download is report (2).txt.`]);
	});

	it("says nothing of a taken name when the page's own name ends in a number", async () => {
		const { directory, complete, guidFile, notices } = await fakeDownloads();
		const { guid, saved } = await guidFile();
		expect(await complete(guid, saved, "report (1).txt")).toBe(path.join(directory, "report (1).txt"));
		expect(notices).toEqual([]);
	});

	it("says that a name was taken when the download ends and again to the wait that takes it later", async () => {
		const { directory, downloads, begin, end, guidFile, report, notices } = await fakeDownloads();
		await Bun.write(report, "the user's own");
		const { guid, saved } = await guidFile();
		await downloads.enable(directory);
		begin(guid, "report.txt");
		end(guid, "completed", saved);
		while (downloads.list().length === 0) await Bun.sleep(1);
		const free = path.join(directory, "report (1).txt");
		const taken = `report.txt was already in ${directory}, so this download is report (1).txt.`;
		const ended = `A download of https://example.com/ was saved to ${free} (tab.downloads() lists it).`;
		expect(notices.splice(0)).toEqual([ended, taken]);
		expect((await downloads.wait()).path).toBe(free);
		expect(notices).toEqual([taken]);
	});

	it("gives downloads that end at once in several tabs a name each", async () => {
		const wanted = await tempDir();
		await Bun.write(path.join(wanted, "report.txt"), "the user's own");
		const tabs = Array.from({ length: 8 }, (_, tab) => `tab ${tab}`);
		const paths = await Promise.all(
			tabs.map(async content => {
				const { complete, guidFile } = await fakeDownloads();
				const { guid, saved } = await guidFile(content);
				return await complete(guid, saved, "report.txt", { dir: wanted });
			}),
		);
		expect(paths.toSorted()).toEqual(tabs.map((_, tab) => path.join(wanted, `report (${tab + 1}).txt`)));
		expect(await Promise.all(paths.map(file => Bun.file(file).text()))).toEqual(tabs);
		expect(await Bun.file(path.join(wanted, "report.txt")).text()).toBe("the user's own");
	});

	it.each([
		{ taken: "the asked folder", asks: {}, lands: "report (1).txt", own: "the user's own" },
		{ taken: "the asked folder", asks: { filename: "report.txt" }, lands: "report.txt", own: "bytes" },
		{
			taken: "the asked folder",
			asks: { filename: "report (1).txt" },
			lands: "report (1).txt",
			own: "the user's own",
		},
		{ taken: "the tab's folder", asks: {}, lands: "report.txt", own: "the user's own" },
	])("saves $lands where a wait asks with $asks, its name taken in $taken", async ({ taken, asks, lands, own }) => {
		const { directory, complete, guidFile, notices } = await fakeDownloads();
		const wanted = await tempDir();
		const { guid, saved } = await guidFile();
		const older = path.join(taken === "the asked folder" ? wanted : directory, "report.txt");
		await Bun.write(older, "the user's own");
		expect(await complete(guid, saved, "report.txt", { dir: wanted, ...asks })).toBe(path.join(wanted, lands));
		expect(await Bun.file(path.join(wanted, lands)).text()).toBe("bytes");
		expect(await Bun.file(older).text()).toBe(own);
		// A name the caller gave tells of no other file.
		const renamed = lands === "report (1).txt" && !("filename" in asks);
		expect(notices).toEqual(
			renamed ? [`report.txt was already in ${wanted}, so this download is report (1).txt.`] : [],
		);
	});

	it("takes a finished download out of the hidden folder, whichever session of the browser moves it first", async () => {
		const { directory, hidden, downloads, complete, report } = await fakeDownloads();
		await downloads.enable(directory);
		const guids = [crypto.randomUUID(), crypto.randomUUID()] as const;
		await Bun.write(path.join(hidden, guids[0]), "bytes");
		expect(await complete(guids[0], path.join(hidden, guids[0]))).toBe(report);
		// Another tab's session heard this one finish first.
		await Bun.write(path.join(directory, guids[1]), "later");
		const moved = await complete(guids[1], path.join(hidden, guids[1]));
		expect(moved).toBe(path.join(directory, "report (1).txt"));
		expect(await Bun.file(moved).text()).toBe("later");
		expect(await downloads.close()).toBeUndefined();
		expect((await fs.readdir(directory)).sort()).toEqual(["report (1).txt", "report.txt"]);
	});

	it("takes a finished download out of the hidden folder while another session of the browser moves it", async () => {
		const { directory, hidden, downloads, complete, report } = await fakeDownloads();
		await downloads.enable(directory);
		const guid = crypto.randomUUID();
		const saved = path.join(hidden, guid);
		await Bun.write(saved, "bytes");
		// Between this session's first look and its next, the other one moves the file.
		const { lstat } = fs;
		spyOn(fs, "lstat").mockImplementationOnce((file =>
			lstat(file).finally(() => fs.rename(saved, path.join(directory, guid)))) as typeof lstat);
		expect(await complete(guid, saved)).toBe(report);
		expect(await Bun.file(report).text()).toBe("bytes");
		expect(await Bun.file(path.join(directory, guid)).exists()).toBe(false);
	});

	it("keeps the user's changes to a finished download when a backup brings its hidden folder back", async () => {
		const { directory, hidden, downloads } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const [own, saved] = [path.join(directory, guid), path.join(hidden, guid)];
		await Bun.write(own, "the user's own");
		await Bun.write(saved, "bytes");
		await downloads.enable(directory);
		expect(await Bun.file(own).text()).toBe("the user's own");
		expect(await Bun.file(saved).text()).toBe("bytes");
	});

	it("takes a finished download no tab tracks out of another tab's hidden folder, under its GUID", async () => {
		const { directory, elsewhere, downloads, end } = await fakeDownloads();
		await downloads.enable(directory);
		const guid = crypto.randomUUID();
		const saved = path.join(elsewhere, ".omp-downloads-other", guid);
		await Bun.write(saved, "bytes");
		end(guid, "completed", saved);
		const arrived = path.join(elsewhere, guid);
		while (!(await Bun.file(arrived).exists())) await Bun.sleep(1);
		expect(await Bun.file(arrived).text()).toBe("bytes");
		expect(await fs.readdir(path.dirname(saved))).toEqual([]);
	});

	/** Longer ago than the time after which a leftover counts as abandoned. */
	const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000 - 60_000);

	const unfinishedName = () => `${crypto.randomUUID()}.crdownload`;

	it("clears what ended tabs left in the hidden folders of the folder a tab opens with", async () => {
		const { directory, downloads } = await fakeDownloads();
		const guid = crypto.randomUUID();
		const left = (tab: string, file: string) => path.join(directory, `.omp-downloads-${tab}`, file);
		const files = {
			complete: left("a", guid),
			old: left("a", unfinishedName()),
			fresh: left("b", unfinishedName()),
			own: path.join(directory, "own", unfinishedName()),
		};
		for (const file of Object.values(files)) await Bun.write(file, "bytes");
		// Chrome of another tab can have made this one just now, for a file it is about to save.
		await fs.mkdir(path.join(directory, ".omp-downloads-fresh"));
		const emptied = path.dirname(files.old);
		for (const entry of [files.old, files.own, emptied]) await fs.utimes(entry, dayAgo, dayAgo);
		await downloads.enable(directory);
		expect((await fs.readdir(directory)).sort()).toEqual(
			[".omp-downloads-b", ".omp-downloads-fresh", guid, "own"].sort(),
		);
		expect(await Bun.file(files.own).exists()).toBe(true);
		expect(await Bun.file(files.fresh).exists()).toBe(true);
		expect(await Bun.file(path.join(directory, guid)).text()).toBe("bytes");

		// Each wait enables again, when Chromium may be about to save into the old, empty folder of a tab long open.
		await fs.mkdir(emptied);
		await fs.utimes(emptied, dayAgo, dayAgo);
		await downloads.enable(directory);
		expect(await fs.readdir(emptied)).toEqual([]);
	});

	it.each([
		{ kind: "a file of another name", name: "keep.crdownload", make: (file: string) => Bun.write(file, "bytes") },
		{
			kind: "a link",
			name: unfinishedName(),
			make: async (file: string) => {
				const target = path.join(await tempDir(), "own");
				await Bun.write(target, "bytes");
				await fs.utimes(target, dayAgo, dayAgo);
				await fs.symlink(target, file);
			},
		},
		{ kind: "a directory", name: unfinishedName(), make: (file: string) => fs.mkdir(file) },
		{
			kind: "a complete download it cannot move",
			name: crypto.randomUUID(),
			make: async (file: string) => {
				await Bun.write(file, "bytes");
				spyOn(fs, "rename").mockRejectedValueOnce(new Error("EACCES"));
			},
		},
	])(
		"deletes only Chromium's old unfinished file from a hidden folder, not $kind beside it",
		async ({ name, make }) => {
			const { directory, downloads } = await fakeDownloads();
			const folder = path.join(directory, ".omp-downloads-personal");
			const unfinished = path.join(folder, unfinishedName());
			await Bun.write(unfinished, "bytes");
			await make(path.join(folder, name));
			for (const entry of [unfinished, path.join(folder, name)]) await fs.utimes(entry, dayAgo, dayAgo);
			await downloads.enable(directory);
			expect(await fs.readdir(folder)).toEqual([name]);
		},
	);

	it("opens a tab when a leftover cannot be deleted, and still clears the others", async () => {
		const { directory, downloads } = await fakeDownloads();
		const folders = ["a", "b"].map(tab => path.join(directory, `.omp-downloads-${tab}`));
		for (const folder of folders) {
			const files = [path.join(folder, unfinishedName()), path.join(folder, unfinishedName())];
			for (const file of files) await Bun.write(file, "bytes");
			for (const entry of [...files, folder]) await fs.utimes(entry, dayAgo, dayAgo);
		}
		// Whichever the cleanup comes to first: the order in which a folder lists its entries is not the test's to choose.
		spyOn(fs, "rm").mockRejectedValueOnce(new Error("EACCES"));
		await downloads.enable(directory);
		const [folder, ...others] = await fs.readdir(directory);
		expect(others).toEqual([]);
		expect(await fs.readdir(path.join(directory, folder!))).toHaveLength(1);
	});

	it("names its hidden folder at the close only for a running download whose file is there", async () => {
		const { directory, hidden, elsewhere, downloads, begin } = await fakeDownloads();
		await downloads.enable(directory);
		const [own, other] = [crypto.randomUUID(), crypto.randomUUID()];
		await Bun.write(path.join(hidden, `${own}.crdownload`), "bytes");
		// Chrome has one folder for all its tabs: that of the tab that opened or waited last.
		await Bun.write(path.join(elsewhere, ".omp-downloads-other", `${other}.crdownload`), "bytes");
		begin(own, "own.txt", "https://example.com/own");
		begin(other, "other.txt", "https://example.com/other");
		const note = await downloads.close();
		expect(note).toContain(`the download of https://example.com/own. Its unfinished file is in ${hidden}.`);
		expect(note).not.toContain("https://example.com/other");
	});

	it("says nothing at the close of a running download that Chrome saves in another tab's folder", async () => {
		const { directory, elsewhere, downloads, begin } = await fakeDownloads();
		await downloads.enable(directory);
		const guid = crypto.randomUUID();
		await Bun.write(path.join(elsewhere, ".omp-downloads-other", `${guid}.crdownload`), "bytes");
		begin(guid, "report.txt");
		expect(await downloads.close()).toBeUndefined();
	});

	it("opens a tab on a folder it cannot list", async () => {
		const { directory, downloads } = await fakeDownloads();
		const listed = spyOn(fs, "readdir").mockRejectedValueOnce(new Error("EACCES"));
		await downloads.enable(directory);
		expect(listed).toHaveBeenCalledTimes(1);
	});

	it("lets Chromium save straight into the tab's temporary folder when the user named none", async () => {
		const temporary = path.join(os.tmpdir(), "omp-downloads-tab");
		tempDirs.push(temporary);
		const paths: unknown[] = [];
		const { downloads } = await fakeDownloads(async (_method, params) => {
			paths.push((params as { downloadPath?: string }).downloadPath);
		});
		await downloads.enable();
		expect(paths).toEqual([temporary]);
	});

	it.each(["a trailing slash", "a link"])(
		"leaves a download as it is when a wait names its own folder with %s",
		async spelling => {
			const { directory, elsewhere, complete, guidFile, report, notices } = await fakeDownloads();
			const link = path.join(elsewhere, "link");
			await fs.symlink(directory, link);
			const { guid, saved } = await guidFile();
			const dir = spelling === "a link" ? link : directory + path.sep;
			expect(await complete(guid, saved, "report.txt", { dir })).toBe(report);
			expect(await fs.readdir(directory)).toEqual(["report.txt"]);
			expect(notices).toEqual([]);
		},
	);

	// A network disk can stamp files with a clock behind this machine's.
	it("moves a file of a browser omp started where a wait asks, whatever its time", async () => {
		const { complete, guidFile } = await fakeDownloads();
		const wanted = await tempDir();
		const { guid, saved } = await guidFile();
		await fs.utimes(saved, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
		expect(await complete(guid, saved, "report.txt", { dir: wanted })).toBe(path.join(wanted, "report.txt"));
	});

	// Without omp's patch, as in an install from npm, puppeteer runs `page.evaluate` in the page's own world.
	it("keeps a file whose name a page can make of the id it answers a fetch with", async () => {
		const directory = await tempDir();
		const own = path.join(directory, "report.pdf.omp-chosen.part");
		await Bun.write(own, "the user's own");
		const answers = [
			{
				id: "chosen",
				ok: true,
				status: 200,
				statusText: "OK",
				url: "https://example.com/report.pdf",
				contentType: "application/pdf",
				disposition: null,
			},
			{ data: btoa("bytes"), done: true },
		];
		const page = { evaluate: async () => answers.shift() } as unknown as Page;
		const fetched = await fetchFileFromPage(page, "/report.pdf", { directory });
		expect(fetched.path).toBe(path.join(directory, "report.pdf"));
		expect(await Bun.file(fetched.path).text()).toBe("bytes");
		expect(await Bun.file(own).text()).toBe("the user's own");
		expect((await fs.readdir(directory)).toSorted()).toEqual(["report.pdf", "report.pdf.omp-chosen.part"]);
	});

	// A Chrome on another machine can name a path where this machine has a file of the user's.
	it.each(["older", "of another size", "a link"])(
		"does not move the file at Chrome's path when it is %s",
		async kind => {
			const { directory, elsewhere, downloads, complete, report, notices } = await fakeDownloads(
				async () => undefined,
				false,
			);
			await downloads.enable(directory);
			const file = path.join(elsewhere, "report.txt");
			const own = kind === "a link" ? path.join(elsewhere, "own.t") : file;
			const content = kind === "of another size" ? "the user's own" : "bytes";
			await Bun.write(own, content);
			if (kind === "older") await fs.utimes(own, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
			// The link itself is five bytes long too, so its size does not give it away.
			if (kind === "a link") await fs.symlink("own.t", file);
			expect(await complete(crypto.randomUUID(), file, "report.txt", { filename: "asked.txt" })).toBe(file);
			expect(await Bun.file(own).text()).toBe(content);
			expect(await fs.readdir(directory)).toEqual([]);
			// The tab's folder, then the name the wait asked for.
			expect(notices).toEqual([
				expect.stringContaining(`omp did not move ${file} to ${report}: `),
				expect.stringContaining(`omp did not move ${file} to ${path.join(elsewhere, "asked.txt")}: `),
			]);
		},
	);

	it("fails the wait when a connected Chrome does not say where it saved, whatever the tab's folder holds", async () => {
		const { complete, report } = await fakeDownloads(async () => undefined, false);
		await Bun.write(report, "bytes");
		expect(await rejectionOf(complete(crypto.randomUUID(), undefined))).toMatchObject({
			message: expect.stringContaining("did not say where"),
		});
		expect(await Bun.file(report).text()).toBe("bytes");
	});

	it.each([
		{ browser: "omp started", perTab: true },
		{ browser: "connected with a window", perTab: false },
	])("names the user's part in a stalled or cancelled download of a browser $browser", async ({ perTab }) => {
		const { downloads, begin, end, notices } = await fakeDownloads(async () => undefined, perTab);
		const guid = crypto.randomUUID();
		const waiting = downloads.wait();
		await downloads.arming;
		begin(guid, "report.txt");
		const running = "a download of https://example.com/ is still running (0 bytes)";
		expect(downloads.timeoutNote(0)).toBe(
			perTab
				? running
				: `${running}; Chrome may be waiting for its user: a Save As window, or a warning about the file`,
		);
		end(guid, "canceled");
		expect(await waiting).toMatchObject({ path: "", state: "interrupted", error: "canceled" });
		expect(notices).toEqual(
			perTab
				? []
				: [
						'Chrome cancelled the download of https://example.com/ and saved nothing. If "Ask where to save each file" is on, its Save As window was closed or could not open. tab.fetchFile(url) saves without that window.',
					],
		);
	});

	it("reports a download whose suggested name is not a string where Chromium saved it", async () => {
		const { complete, guidFile } = await fakeDownloads();
		const { guid, saved } = await guidFile();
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
		expect(await rejectionOf(downloads.wait({ signal: controller.signal }))).toBe(controller.signal.reason);
		// A second enable runs the same steps, so an enable the wait started has failed by now, inside this test, where
		// Bun fails it if nothing handled the rejection.
		expect(await rejectionOf(downloads.enable())).toBeInstanceOf(Error);
	});

	it("rejects a wait aborted while downloads are being enabled with the caller's reason", async () => {
		const enabling = Promise.withResolvers<void>();
		const { downloads } = await fakeDownloads(() => enabling.promise);
		const controller = new AbortController();
		const waiting = rejectionOf(downloads.wait({ signal: controller.signal }));
		const reason = new Error("cancelled");
		controller.abort(reason);
		expect(await waiting).toBe(reason);
		enabling.resolve();
	});

	/**
	 * A relay tab's downloads: the relay's root-session `OMP.*` events for tab `PAGEx.1`, and its answer to each
	 * `OMP.*` command from `answer`.
	 */
	function fakeRelayDownloads(answer: (method: string, params: Record<string, unknown>) => unknown = () => ({})) {
		const listeners = new Map<string, (event: unknown) => void>();
		const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
		const notices: string[] = [];
		const connection = {
			send: async (method: string, params: Record<string, unknown>) => {
				sent.push({ method, params });
				return answer(method, params);
			},
			createSession: () => undefined,
			on: (event: string, listener: (event: unknown) => void) => listeners.set(event, listener),
			off: (event: string) => listeners.delete(event),
		};
		const page = {
			frames: () => [{ url: () => "https://bank.example/statements" }],
			mainFrame: () => undefined,
			on: () => undefined,
			off: () => undefined,
		} as unknown as Page;
		const browser = { _connection: connection } as unknown as Browser;
		const downloads = new DownloadManager(browser, page, "PAGEx.1", {
			perTab: false,
			relay: true,
			notice: text => {
				notices.push(text);
				return true;
			},
		});
		const item = (overrides: Record<string, unknown>) => ({
			id: 7,
			url: "https://bank.example/export?id=1",
			finalUrl: "https://bank.example/export?id=1",
			referrer: "https://bank.example/statements",
			filename: "",
			mime: "text/csv",
			totalBytes: 8,
			fileSize: -1,
			bytesReceived: 0,
			state: "in_progress",
			danger: "safe",
			startTime: "2026-12-03T10:00:00.000Z",
			...overrides,
		});
		const emit = (download: Record<string, unknown>, targetId = "PAGEx.1") =>
			listeners.get("OMP.download")!({ targetId, download });
		return { downloads, sent, notices, listeners, item, emit };
	}

	it("resolves a relay wait with Chrome's download item and lists it, from the relay's events alone", async () => {
		const saved = path.join(await tempDir("omp-relay-item-"), "statement.csv");
		await Bun.write(saved, "a,b\n1,2\n");
		const { downloads, sent, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait();
		await downloads.arming;
		// Listening from the start, the tab first asks for what came while no worker drove it; the wait then arms it.
		expect(sent[0]).toMatchObject({ method: "OMP.armDownloads", params: { targetId: "PAGEx.1", armed: false } });
		expect(sent[1]).toMatchObject({
			method: "OMP.armDownloads",
			params: { targetId: "PAGEx.1", armed: true, wait: true, frames: ["https://bank.example/statements"] },
		});
		emit(item({}));
		emit(
			item({
				filename: saved,
				suggestedFilename: "statement.csv",
				state: "complete",
				bytesReceived: 8,
				fileSize: 8,
			}),
		);
		const expected = {
			path: saved,
			suggestedFilename: "statement.csv",
			filename: "statement.csv",
			url: "https://bank.example/export?id=1",
			finalUrl: "https://bank.example/export?id=1",
			mimeType: "text/csv",
			bytes: 8,
			state: "complete" as const,
		};
		expect(await waiting).toEqual(expected);
		expect(downloads.list()).toEqual([expected]);
	});

	it("moves a relay download where the wait asked, after asking Chrome for its name", async () => {
		const chromeFolder = await tempDir("omp-relay-chrome-");
		const wanted = await tempDir("omp-relay-wanted-");
		const saved = path.join(chromeFolder, "march.csv");
		await Bun.write(saved, "data");
		const { downloads, sent, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait({ dir: wanted, filename: "march.csv" });
		await downloads.arming;
		expect(sent.at(-1)?.params).toMatchObject({ wait: true, filename: "march.csv" });
		emit(item({ filename: saved, state: "complete", fileSize: 4 }));
		const download = await waiting;
		expect(download.path).toBe(path.join(wanted, "march.csv"));
		expect(await Bun.file(download.path).text()).toBe("data");
		expect(downloads.list()[0]?.path).toBe(download.path);
	});

	it("leaves the file at a relay download's path when it is not the one Chrome saved", async () => {
		const wanted = await tempDir("omp-relay-wanted-");
		const own = path.join(await tempDir("omp-relay-chrome-"), "march.csv");
		await Bun.write(own, "the user's own");
		const { downloads, notices, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait({ dir: wanted });
		await downloads.arming;
		emit(item({ filename: own, state: "complete", fileSize: 4 }));
		expect((await waiting).path).toBe(own);
		expect(await Bun.file(own).text()).toBe("the user's own");
		expect(notices).toEqual([expect.stringContaining(`omp did not move ${own} to `)]);
	});

	it("resolves a relay wait with an interrupted download and Chrome's reason, and lists it", async () => {
		const { downloads, notices, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const waiting = downloads.wait();
		await downloads.arming;
		emit(item({ state: "interrupted", error: "NETWORK_FAILED", bytesReceived: 3 }));
		const download = await waiting;
		expect(download).toMatchObject({ path: "", state: "interrupted", error: "NETWORK_FAILED", bytes: 3 });
		expect(downloads.list()).toEqual([download]);
		expect(notices).toEqual([]);
	});

	it("reports a download Chrome refused as blocked", async () => {
		const { downloads, item, emit } = fakeRelayDownloads();
		await downloads.start();
		emit(item({ state: "interrupted", error: "FILE_BLOCKED" }));
		expect(await downloads.wait()).toMatchObject({ state: "blocked", error: "FILE_BLOCKED" });
	});

	it("fails a relay wait at once when Chrome's multiple-downloads setting blocks the site", async () => {
		const { downloads, sent } = fakeRelayDownloads(method =>
			method === "OMP.armDownloads"
				? { setting: { origin: "https://bank.example", setting: "block", changed: false } }
				: {},
		);
		await downloads.start();
		const error = await rejectionOf(downloads.wait());
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).toContain(
			"blocked by the multiple-downloads setting for https://bank.example",
		);
		expect(sent.map(command => [command.method, command.params.wait])).toEqual([
			["OMP.armDownloads", undefined],
			["OMP.armDownloads", true],
		]);
	});

	it("tells the user once when a wait lets the site download without Chrome's prompt", async () => {
		const { downloads, notices } = fakeRelayDownloads(() => ({
			setting: { origin: "https://bank.example", setting: "allow", changed: true },
		}));
		await downloads.start();
		const controller = new AbortController();
		const first = rejectionOf(downloads.wait({ signal: controller.signal }));
		await downloads.arming;
		controller.abort(new Error("done"));
		await first;
		const again = new AbortController();
		const second = rejectionOf(downloads.wait({ signal: again.signal }));
		await downloads.arming;
		again.abort(new Error("done"));
		await second;
		expect(notices.filter(text => text.includes("https://bank.example"))).toHaveLength(1);
	});

	it("takes no other tab's relay downloads, and names what it saw when its wait times out", async () => {
		const { downloads, listeners, item, emit } = fakeRelayDownloads();
		await downloads.start();
		const since = Date.now();
		emit(item({ state: "complete", filename: "/elsewhere/other.csv" }), "PAGEx.2");
		listeners.get("OMP.downloadSeen")!({
			targetId: "PAGEx.1",
			url: "https://other.example/report.pdf",
			reason: "it started in another tab omp drives",
		});
		expect(downloads.list()).toEqual([]);
		expect(downloads.timeoutNote(since)).toBe(
			"a download of https://other.example/report.pdf started but is not this tab's: it started in another tab omp drives",
		);
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser open options", () => {
	const servers: Array<{ stop(force?: boolean): void }> = [];
	afterEach(() => {
		mock.restore();
		for (const server of servers.splice(0)) server.stop(true);
	});

	function serve(fetch: (url: URL, request: Request) => Response | Promise<Response>) {
		const server = Bun.serve({ port: 0, fetch: request => fetch(new URL(request.url), request) });
		servers.push(server);
		return server;
	}
	const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
	const payload = new TextEncoder().encode("download payload\n");
	const attachment = (body: string | Uint8Array = payload) =>
		new Response(body, {
			headers: {
				"content-type": "application/octet-stream",
				"content-disposition": 'attachment; filename="fixture.bin"',
			},
		});
	const LINK = '<a id="download" href="/file">download</a>';
	/** Run code that clicks `#download` (in `doc`) while waiting for the download, returning the download. */
	const clickDownload = (timeout: number, beforeClick = "", doc = "document") =>
		[
			`const pending = tab.waitForDownload({ timeout: ${timeout} });`,
			beforeClick,
			`await tab.evaluate(() => ${doc}.querySelector('#download').click());`,
			"return await pending;",
		].join("\n");

	it("applies open and runtime init scripts across navigations", async () => {
		const { run, call, open } = browserHost();
		const name = `init-${crypto.randomUUID()}`;
		await open({
			name,
			url: "data:text/html,<title>first</title>",
			init_scripts: ["globalThis.__omp_init = (globalThis.__omp_init || 0) + 1"],
		});
		const after = (title: string, global: string) =>
			run(
				name,
				`await tab.goto('data:text/html,<title>${title}</title>'); return await tab.evaluate(() => globalThis.${global});`,
			);
		expect(await run(name, "return await tab.evaluate(() => globalThis.__omp_init);")).toBe(1);
		expect(await after("second", "__omp_init")).toBe(1);
		const added = (await call(name, "addInitScript", "globalThis.__omp_runtime = 42")) as { id: string };
		expect(typeof added.id).toBe("string");
		expect(await after("third", "__omp_runtime")).toBe(42);
		expect(await call(name, "initScripts")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: added.id, source: expect.stringContaining("__omp_runtime") }),
			]),
		);
		await call(name, "removeInitScript", added.id);
		expect(await after("fourth", "__omp_runtime")).toBeUndefined();
	});

	it("overrides navigator and request user agents", async () => {
		const seen = Promise.withResolvers<string>();
		const server = serve((_url, request) => {
			seen.resolve(request.headers.get("user-agent") ?? "");
			return html("<title>ua</title>");
		});
		const { run, open } = browserHost();
		const name = `ua-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, user_agent: "omp-open-options/1.0" });
		expect(await run(name, "return await tab.evaluate(() => navigator.userAgent);")).toBe("omp-open-options/1.0");
		expect(await seen.promise).toBe("omp-open-options/1.0");
	});

	it("accepts an untrusted certificate for the tab's lifetime, across a worker recycle, and checks it again once the tab closes", async () => {
		const serveUntrusted = () => {
			const server = Bun.serve({
				port: 0,
				tls: { cert: CLAUDE_TRACE_DEBUG_CERT, key: CLAUDE_TRACE_DEBUG_KEY },
				fetch: () => html("<title>untrusted</title>"),
			});
			servers.push(server);
			return server;
		};
		const server = serveUntrusted();
		// Fresh origins after the recycle and after close: Chromium reuses an accepted connection to an origin.
		const recycled = serveUntrusted();
		const later = serveUntrusted();
		// Launched without --ignore-certificate-errors and attached over an app CDP URL, as the shared
		// browser is: only the tab's CDP override can accept the certificate.
		const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({ headless: true });
		try {
			const [page] = await browser.pages();
			if (!page) throw new Error("Expected the launched browser to expose a page");
			const { invoke, run, open } = browserHost();
			const name = `tls-${crypto.randomUUID()}`;
			await open({ name, url: server.url.href, app: `http://${new URL(wsEndpoint).host}`, insecure: true });
			expect(await run(name, "await tab.reload(); return await tab.title();")).toBe("untrusted");
			const opened = getTab(name);
			const worker = opened?.backend === "worker" ? opened.worker : undefined;
			// A worker that exits on its own is recycled: the tab is reattached to a new worker on the same page. The
			// rejection's stack never touches the run's source, so the run guard leaves it to end the worker.
			const endWorker = `const err = new Error("library-internal");
err.stack = "Error: library-internal\\n    at #onFileChooser (puppeteer/Page.js:1:1)";
Promise.reject(err);
await Promise.withResolvers().promise;`;
			expect(await rejectionOf(run(name, endWorker))).toMatchObject({
				message: expect.stringContaining("the tab is being reattached"),
			});
			const tab = getTab(name);
			if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
			expect(await tab.workerRecovery).toBe(true);
			expect(tab.worker).not.toBe(worker);
			expect(
				await run(name, `await tab.goto(${JSON.stringify(recycled.url.href)}); return await tab.title();`),
			).toBe("untrusted");
			await invoke({ action: "close", name });
			// The borrowed page outlives the tab; its certificate checks come back with the override released.
			expect(await rejectionOf(page.goto(later.url.href))).toMatchObject({
				message: expect.stringContaining("net::ERR_CERT_AUTHORITY_INVALID"),
			});
		} finally {
			await closeLaunchedBrowser({ browser, userDataDir });
			if (userDataDir) await removeUserDataDir(userDataDir);
		}
	}, 30_000);

	it("reports an open on one line, naming the page only when it is not the requested URL", async () => {
		const server = serve((url, request) => {
			if (url.pathname === "/moved") {
				return Response.redirect(new URL("/landed?token=s3cret#frag", request.url).href, 302);
			}
			return html(`<title>${url.pathname === "/landed" ? "Landed" : "Requested page"}</title>`);
		});
		const { open } = browserHost();
		const name = `one-line-${crypto.randomUUID()}`;

		const opened = await open({ name, url: server.url.origin });
		expect(opened).toMatch(new RegExp(`^Opened tab "${name}" on [^\\n]+, titled "Requested page"$`));
		expect(opened).not.toContain(", at http");

		const landed = new URL("/landed", server.url).href;
		const reused = await open({ name, url: new URL("/moved", server.url).href });
		expect(reused).toBe(reused.split("\n")[0]);
		expect(reused).toStartWith(`Reused tab "${name}" on `);
		expect(reused).toEndWith(`, at ${landed}, titled "Landed"`);
		expect(reused).not.toContain("s3cret");
		expect(await open({ name })).toEndWith(`, at ${landed}, titled "Landed"`);
	});

	it("closes the tab its open created when the navigation fails outright, but keeps a reused one", async () => {
		const refused = Bun.serve({ port: 0, fetch: () => new Response("") });
		const url = refused.url.href;
		refused.stop(true);
		const { invoke, open } = browserHost();
		const tabNames = async () =>
			(returnedValue(await invoke({ action: "tabs" })) as Array<{ name: string }>).map(tab => tab.name);
		const name = `refused-${crypto.randomUUID()}`;
		const keptNote = `browser.tab(${JSON.stringify(name)})`;

		const fresh = await rejectionOf(open({ name, url }));
		expect(fresh).toMatchObject({ message: expect.stringContaining("net::ERR_CONNECTION_REFUSED") });
		expect(fresh).not.toMatchObject({ message: expect.stringContaining(keptNote) });
		expect(getTab(name)).toBeUndefined();
		expect(await tabNames()).not.toContain(name);

		await open({ name, url: "data:text/html,<title>kept</title>" });
		expect(await rejectionOf(open({ name, url }))).toMatchObject({ message: expect.stringContaining(keptNote) });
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
		const { invoke } = browserHost();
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
		const server = serve(async url => {
			const tab = url.searchParams.get("tab");
			if (url.pathname === "/gate") {
				gateReached.resolve();
				await gateOpened.promise;
				return new Response("open");
			}
			if (url.pathname === "/file") return attachment(`tab ${tab}, download ${++served}\n`);
			return html(`<a id="download" href="/file?tab=${tab}">download</a>`);
		});
		const first = await tempDir();
		const second = await tempDir();
		try {
			const { invoke, run, open } = browserHost();
			const download = async (name: string, beforeClick = "") =>
				(await run(name, clickDownload(5000, beforeClick))) as { path: string };
			const expectSaved = async (name: string, dir: string, content: string, beforeClick?: string) => {
				expect((await download(name, beforeClick)).path).toBe(path.join(dir, "fixture.bin"));
				expect(await Bun.file(path.join(dir, "fixture.bin")).text()).toBe(content);
			};
			const firstTab = `download-${crypto.randomUUID()}`;
			const secondTab = `download-${crypto.randomUUID()}`;
			await open({ name: firstTab, url: `${server.url.href}?tab=first`, downloads: first });

			// `tab.title()` waits until the first tab's wait has pointed the browser's download folder at its own; the
			// second tab then opens and points it at its own before the first tab's download starts.
			const gate = JSON.stringify(`${server.url.href}gate`);
			const firstDownload = expectSaved(
				firstTab,
				first,
				"tab first, download 1\n",
				`await tab.title(); await fetch(${gate});`,
			);
			await gateReached.promise;
			await open({ name: secondTab, url: `${server.url.href}?tab=second`, downloads: second });
			gateOpened.resolve();
			await firstDownload;
			expect((await fs.readdir(second)).filter(file => !file.startsWith(".omp-downloads-"))).toEqual([]);

			await expectSaved(secondTab, second, "tab second, download 2\n");
			await invoke({ action: "close", name: secondTab });
			expect((await download(firstTab)).path).toBe(path.join(first, "fixture (1).bin"));
			expect(await Bun.file(path.join(first, "fixture (1).bin")).text()).toBe("tab first, download 3\n");
			expect(await Bun.file(path.join(first, "fixture.bin")).text()).toBe("tab first, download 1\n");
		} finally {
			gateOpened.resolve();
		}
	}, 20_000);

	it("saves a download started inside the tab's iframe into the tab's downloads directory", async () => {
		const server = serve(url => {
			if (url.pathname === "/file") return attachment();
			return html(url.pathname === "/frame" ? LINK : '<iframe src="/frame"></iframe>');
		});
		const directory = await tempDir();
		const { run, open } = browserHost();
		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, wait_until: "load", downloads: directory });
		const download = (await run(
			name,
			clickDownload(3000, "", "document.querySelector('iframe').contentDocument"),
		)) as { path: string };
		expect(download.path).toBe(path.join(directory, "fixture.bin"));
		expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
	});

	it("waits for a completed download and records it, with or without a downloads directory", async () => {
		const server = serve(url => (url.pathname === "/file" ? attachment() : html(LINK)));
		const directory = await tempDir();
		const { run, call, open } = browserHost();
		type Download = { path: string; suggestedFilename: string; url: string; bytes: number };

		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, downloads: directory });
		const download = (await run(name, clickDownload(5000))) as Download;
		expect(download).toEqual({
			...download,
			path: path.join(directory, "fixture.bin"),
			suggestedFilename: "fixture.bin",
			url: `${server.url.href}file`,
			bytes: payload.byteLength,
		});
		expect(new Uint8Array(await Bun.file(download.path).arrayBuffer())).toEqual(payload);
		expect(await call(name, "downloads")).toEqual([download]);

		// A download started right after waitForDownload on a tab opened without a downloads directory.
		const bare = `download-${crypto.randomUUID()}`;
		await open({ name: bare, url: server.url.href });
		const tracked = (await run(bare, clickDownload(3000))) as Download;
		tempDirs.push(path.dirname(tracked.path));
		expect(path.dirname(tracked.path)).toStartWith(path.join(os.tmpdir(), "omp-downloads-"));
		expect(tracked.bytes).toBe(payload.byteLength);
		expect(new Uint8Array(await Bun.file(tracked.path).arrayBuffer())).toEqual(payload);
	});

	it("names and moves a download where the wait asks, and saves a PDF the tab opens as its download", async () => {
		const pdf =
			"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
		const server = serve(url => {
			if (url.pathname === "/file") return attachment();
			if (url.pathname === "/statement.pdf")
				return new Response(pdf, { headers: { "content-type": "application/pdf" } });
			return html(`${LINK}<a id="pdf" href="/statement.pdf">statement</a>`);
		});
		const { run, open } = browserHost();
		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href });
		const wanted = await tempDir();
		const placed = (await run(
			name,
			`const pending = tab.waitForDownload({ dir: ${JSON.stringify(wanted)}, filename: "renamed.bin", timeout: 5000 }); await tab.click('#download'); return await pending;`,
		)) as { path: string; filename: string; state: string };
		expect(placed).toMatchObject({
			path: path.join(wanted, "renamed.bin"),
			filename: "renamed.bin",
			state: "complete",
		});
		expect(new Uint8Array(await Bun.file(placed.path).arrayBuffer())).toEqual(payload);

		const saved = (await run(
			name,
			"const pending = tab.waitForDownload({ timeout: 8000 }); await tab.click('#pdf'); return await pending;",
		)) as { path: string; mimeType: string; state: string };
		tempDirs.push(path.dirname(saved.path));
		expect(saved).toMatchObject({ state: "complete" });
		expect(await Bun.file(saved.path).text()).toBe(pdf);
	});

	it("keeps a file already in the folder when the page downloads or fetches one of its name", async () => {
		const server = serve(url => (url.pathname === "/file" ? attachment() : html(LINK)));
		const directory = await tempDir();
		const own = path.join(directory, "fixture.bin");
		await Bun.write(own, "the user's own");
		const { run, open, printed } = browserHost();
		const name = `download-${crypto.randomUUID()}`;
		await open({ name, url: server.url.href, downloads: directory });

		const taken = `fixture.bin was already in ${directory}, so this download is`;
		expect(await run(name, clickDownload(5000))).toMatchObject({ path: path.join(directory, "fixture (1).bin") });
		expect(printed.splice(0)).toEqual([`${taken} fixture (1).bin.\n`]);
		expect(await run(name, 'return await tab.fetchFile("/file");')).toMatchObject({
			path: path.join(directory, "fixture (2).bin"),
			filename: "fixture (2).bin",
			suggestedFilename: "fixture.bin",
		});
		expect(printed.splice(0)).toEqual([`${taken} fixture (2).bin.\n`]);
		expect(await Bun.file(own).text()).toBe("the user's own");
		for (const file of ["fixture (1).bin", "fixture (2).bin"])
			expect(new Uint8Array(await Bun.file(path.join(directory, file)).arrayBuffer())).toEqual(payload);

		expect(await run(name, 'return await tab.fetchFile("/file", { filename: "fixture.bin" });')).toMatchObject({
			path: own,
		});
		expect(new Uint8Array(await Bun.file(own).arrayBuffer())).toEqual(payload);
		expect(printed).toEqual([]);
	});

	it("keeps an unfinished download out of the user's sight, also after its tab closes, and says where it is", async () => {
		const progressed = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		const held = (first: Uint8Array) =>
			new Response(
				new ReadableStream({
					async start(controller) {
						controller.enqueue(first);
						await ended.promise;
						controller.close();
					},
				}),
				{ headers: { "content-type": "application/octet-stream", "content-disposition": "attachment" } },
			);
		const server = serve(url => {
			switch (url.pathname) {
				case "/file":
					return held(payload);
				case "/background":
					return held(new Uint8Array(100_000));
				case "/sw.js":
					return new Response("self.addEventListener('install', () => self.skipWaiting());", {
						headers: { "content-type": "text/javascript" },
					});
				case "/progressed":
					progressed.resolve();
					return new Response("");
				default:
					// Chrome tells its clients nothing of a Background Fetch, as of the models it fetches for itself.
					return html(`${LINK}<script>(async () => {
						await navigator.serviceWorker.register("/sw.js");
						const { backgroundFetch } = await navigator.serviceWorker.ready;
						const fetching = await backgroundFetch.fetch("one", ["/background"], { downloadTotal: 300000 });
						fetching.onprogress = () => { if (fetching.downloaded > 0) fetch("/progressed"); };
					})()</script>`);
			}
		});
		const directory = await tempDir();
		const hidden = async () =>
			(await fs.readdir(directory)).map(file => (file.startsWith(".omp-downloads-") ? "hidden" : file));
		try {
			const { invoke, run, open } = browserHost();
			const name = `download-${crypto.randomUUID()}`;
			await open({ name, url: server.url.href, downloads: directory });
			await progressed.promise;
			expect(await hidden()).toEqual(["hidden"]);
			const [folder] = await fs.readdir(directory);
			// Chrome can be fetching a file of its own there too.
			expect(await fs.readdir(path.join(directory, folder!))).toContainEqual(expect.stringMatching(/\.crdownload$/));

			await run(name, "await tab.evaluate(() => document.querySelector('#download').click());");
			// Chrome announces a download in its own time, and the close can tell only of one that omp has heard of.
			let asked: string;
			do asked = await rejectionMessage(run(name, "await tab.waitForDownload({ timeout: 100 });"));
			while (asked.includes("no download started"));
			expect(asked).toContain("is still running");
			// The close names the folder of a file that is there, and Chrome makes the file in its own time too.
			const saved = async () => {
				const files = (await fs.readdir(path.join(directory, folder!))).map(file =>
					path.join(directory, folder!, file),
				);
				const contents = await Promise.all(
					files.map(file =>
						Bun.file(file)
							.bytes()
							.catch(() => undefined),
					),
				);
				return contents.some(content => content && Bun.deepEquals(content, payload));
			};
			while (!(await saved())) await Bun.sleep(10);
			// The answer waits only so long for what the worker says of its close. That clock stands still here, since a
			// slow machine takes longer.
			onTestFinished(() => void vi.useRealTimers());
			vi.useFakeTimers();
			const closed = await invoke({ action: "close", name });
			expect(await hidden()).toEqual(["hidden"]);
			expect(closed.content).toEqual([
				{
					type: "text",
					text: `Released managed tab "${name}"\nThe tab closed during the download of ${server.url.href}file. Its unfinished file is in ${path.join(directory, folder!)}. If Chrome still completes it, omp moves it to ${directory}, at the latest when a tab next downloads there.`,
				},
			]);
		} finally {
			ended.resolve();
		}
	}, 60_000);

	it("keeps the user's files in the folder a tab of a connected headless Chrome downloads to", async () => {
		const fetched = Promise.withResolvers<void>();
		const server = serve(url => {
			switch (url.pathname) {
				case "/report.pdf":
					return new Response("the page's", {
						headers: { "content-type": "application/pdf", "content-disposition": "attachment" },
					});
				case "/downloads.html":
					return new Response("x".repeat(300_000), { headers: { "content-type": "application/octet-stream" } });
				case "/sw.js":
					return new Response("self.addEventListener('install', () => self.skipWaiting());", {
						headers: { "content-type": "text/javascript" },
					});
				case "/fetched":
					fetched.resolve();
					return new Response("");
				default:
					// Chrome saves a Background Fetch in the download folder without telling its clients of a download, as
					// it does the models it fetches for itself.
					return html(`<a id="download" href="/report.pdf">report</a><script>(async () => {
						await navigator.serviceWorker.register("/sw.js");
						const { backgroundFetch } = await navigator.serviceWorker.ready;
						const fetching = await backgroundFetch.fetch("one", ["/downloads.html"], { downloadTotal: 300000 });
						fetching.onprogress = () => { if (fetching.result === "success") fetch("/fetched"); };
					})()</script>`);
			}
		});
		const directory = await tempDir();
		const own = ["report.pdf", "downloads.html"].map(file => path.join(directory, file));
		for (const file of own) await Bun.write(file, "the user's own");
		const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({ headless: true });
		try {
			const { run, open } = browserHost();
			const name = `download-${crypto.randomUUID()}`;
			const app = `http://${new URL(wsEndpoint).host}`;
			await open({ name, url: server.url.href, app, downloads: directory });
			const download = (await run(name, clickDownload(5000))) as { path: string };
			await fetched.promise;
			for (const file of own) expect([file, await Bun.file(file).text()]).toEqual([file, "the user's own"]);
			expect(download.path).toBe(path.join(directory, "report (1).pdf"));
			expect(await Bun.file(download.path).text()).toBe("the page's");
		} finally {
			await closeLaunchedBrowser({ browser, userDataDir });
			if (userDataDir) await removeUserDataDir(userDataDir);
		}
	}, 60_000);

	it("answers a click beside a direct waitForDownload with a run that downloads the file", async () => {
		const { invoke, run, call, open } = browserHost();
		const name = `download-busy-${crypto.randomUUID()}`;
		const link = '<a id="export" href="data:text/plain,export payload" download="export.txt">export</a>';
		await open({ name, url: `data:text/html,${encodeURIComponent(link)}` });
		const tab = getTab(name);
		if (!tab) throw new Error("Expected the opened tab");
		// The wait holds the tab a few host awaits after its call starts.
		const holding = Promise.withResolvers<void>();
		const register = tab.pending.set.bind(tab.pending);
		const registered = spyOn(tab.pending, "set").mockImplementation((id, pending) => {
			holding.resolve();
			return register(id, pending);
		});
		const stopWaiting = new AbortController();
		const waiting = invoke(
			{ action: "call", name, chain: [{ method: "waitForDownload", args: [] }] },
			stopWaiting.signal,
		).catch(() => undefined);
		await holding.promise;
		registered.mockRestore();
		const refused = await rejectionOf(call(name, "click", "#export"));
		stopWaiting.abort();
		await waiting;
		// The refusal's own run, as an agent would paste it.
		const code = /tab\.run\("(.+)"\)$/.exec(refused instanceof Error ? refused.message : "")?.[1];
		if (!code) throw new Error(`Expected a tab.run to paste in: ${String(refused)}`);
		const download = (await run(name, code)) as { path: string };
		tempDirs.push(path.dirname(download.path));
		expect(await Bun.file(download.path).text()).toBe("export payload");
	});

	it("tracks downloads on a connection whose first listed browser target belongs to a client that left", async () => {
		// A tab worker's connection lists the browser targets of the clients connected before it, another tab's
		// worker's among them; once that tab closes, `Browser#target()` can name a target Chromium no longer has.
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
		const departed = await chromiumWithDepartedClient();
		try {
			const page = await departed.browser.newPage();
			await page.goto(server.url.href);
			const downloads = new DownloadManager(departed.browser, page, targetIdOf(page.target()), {
				perTab: true,
				relay: false,
				notice: () => true,
			});
			await downloads.enable(directory);
			const waiting = downloads.wait();
			await page.click("#download");
			const download = await waiting;
			expect(download.path).toBe(path.join(directory, "fixture.bin"));
			expect(download.bytes).toBe(payload.byteLength);
			await downloads.close();
		} finally {
			await departed.close();
			server.stop(true);
		}
	}, 60_000);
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
				() => started.launched && closeLaunchedBrowser(started.launched),
				() => started.launched?.userDataDir && removeUserDataDir(started.launched.userDataDir),
			]);
		}, 30_000);
		const launched = await launchHeadlessBrowser({ headless: true }).catch(unlessFinished);
		if (finished || launched === undefined) {
			// The launch settled after the test ended: close what it started.
			if (launched) {
				await closeLaunchedBrowser(launched);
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
