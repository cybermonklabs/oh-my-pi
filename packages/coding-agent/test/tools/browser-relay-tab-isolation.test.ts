import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import type { BrowserDownload } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import {
	buildHeadlessLaunchArgs,
	closeLaunchedBrowser,
	DEFAULT_VIEWPORT,
	ensureChromiumExecutable,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { unpackedExtensionId } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { waitForRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { FOREIGN_FRAME_REFUSAL } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { type RelayServer, startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import type {
	WorkerInbound,
	WorkerInitPayload,
	WorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	releaseTabsForOwner,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const ASSETS = path.resolve(import.meta.dir, "../../src/tools/browser/relay/extension-assets");

interface TestWorker {
	outcome: Promise<Extract<WorkerOutbound, { type: "ready" | "init-failed" }>>;
	close(): Promise<void>;
}

function startWorker(payload: WorkerInitPayload): TestWorker {
	const outcome = Promise.withResolvers<Extract<WorkerOutbound, { type: "ready" | "init-failed" }>>();
	const closed = Promise.withResolvers<void>();
	let receive!: (message: WorkerInbound | WorkerOutbound) => void;
	new WorkerCore(
		{
			send(message) {
				if (message.type === "ready" || message.type === "init-failed") outcome.resolve(message);
			},
			onMessage(handler) {
				receive = handler;
				return () => {};
			},
			close() {
				closed.resolve();
			},
		},
		false,
	);
	receive({ type: "init", payload });
	return {
		outcome: outcome.promise,
		async close() {
			receive({ type: "close" });
			await closed.promise;
		},
	};
}

interface RelayBrowser {
	browser: Browser;
	/** Evaluates `expression` on an extension page, where Chrome's tab and runtime APIs are in scope. */
	inExtension(expression: string): Promise<unknown>;
}

interface RelayFixture extends RelayBrowser {
	server: RelayServer;
	cdpUrl: string;
	origin: string;
	/** The folder the fixture's browsers save downloads to. */
	downloads: string;
	/** The `index`-th request for `/held.csv`, whose body ends only once the test resolves it. */
	heldDownload(index: number): Promise<PromiseWithResolvers<void>>;
	/** Another Chromium with its own profile and the same extension, as a second browser on the relay. */
	launchBrowser(): Promise<RelayBrowser>;
	close(): Promise<void>;
}

/**
 * Headless Chromium running the real relay extension, and any `extensions` beside it, against a relay on a free
 * port, plus a loopback site. A test-only message listener controls its service worker: a programmatic debugger
 * detach does not fire `onDetach`, `testRefuseRemoves` makes that many `chrome.tabs.remove` calls reject first, and
 * `testRefuseAttach` makes the next `chrome.debugger.attach` reject with that error, as Chrome's refusals do.
 * A row arms a gate (`arm`) to hold the worker's next hello before it reads the tabs (`snapshot`) or once it is built
 * (`hello`), its next debugger attach (`attach`), or the answer of its next `chrome.tabs.get`, which it reads at the
 * call (`tabsGet`); `held` waits until the step reaches the gate. `release` lets it go and returns once the relay has
 * read whatever it sent, which it shows by answering a ping, as it does only on a socket whose hello it has read;
 * `synced` returns so for whatever the worker has sent so far, and `pass` lets a gate go and returns once the step has
 * finished. `sent` waits until the worker has sent a message containing `text` since a gate was armed.
 */
async function launchRelayFixture(
	log?: (message: string, data?: Record<string, unknown>) => void,
	extensions: string[] = [],
): Promise<RelayFixture> {
	const port = await findFreeCdpPort();
	const server = startRelayServer({ port, group: false, log });
	const extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-isolation-"));
	// Every fixture browser saves downloads here, as the user's Chrome would its own folder (real names, " (1)" on a clash).
	const downloads = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-downloads-")));
	const profiles: string[] = [];
	const held: Array<PromiseWithResolvers<void>> = [];
	let heldArrived = Promise.withResolvers<void>();
	const pages = Bun.serve({
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			const route = url.pathname;
			const attachment = (name: string) => ({
				"Content-Type": "text/csv",
				"Content-Disposition": `attachment; filename="${name}"`,
			});
			if (route === "/report.csv") return new Response("a,b\n1,2\n", { headers: attachment("report.csv") });
			if (route === "/held.csv") {
				const release = Promise.withResolvers<void>();
				held.push(release);
				heldArrived.resolve();
				heldArrived = Promise.withResolvers<void>();
				const body = new ReadableStream<Uint8Array>({
					async start(controller) {
						controller.enqueue(new TextEncoder().encode("a,b\n"));
						await release.promise;
						controller.enqueue(new TextEncoder().encode("1,2\n"));
						controller.close();
					},
				});
				return new Response(body, { headers: attachment("held.csv") });
			}
			const html =
				route === "/first"
					? `<title>First</title><button onclick="this.textContent='clicked'">First</button><p id="hover" onmouseover="this.textContent='hovered'">Hover</p>`
					: route === "/second"
						? "<title>Second</title><button>Second</button>"
						: route === "/login"
							? `<title>Login ${url.searchParams.get("who")}</title><input id="pw" type="password">`
							: route === "/download"
								? `<title>Download</title><a id="report" href="/report.csv">Report</a><a id="held" href="/held.csv">Held</a>`
								: route === "/framed"
									? // Another site (localhost, not 127.0.0.1), so Chrome runs the frame in its own process and session.
										`<title>Framed</title><iframe src="http://localhost:${url.port}/download"></iframe>`
									: "<title>Human sentinel</title><h1>Keep me</h1>";
			return new Response(html, { headers: { "Content-Type": "text/html" } });
		},
	});
	const browsers: Browser[] = [];
	async function close() {
		// A failed test may leave a held download open; end it so the browser and server can stop.
		for (const release of held) release.resolve();
		try {
			await Promise.all(browsers.map(browser => closeLaunchedBrowser(browser)));
		} finally {
			server.stop();
			pages.stop(true);
			await fs.rm(extensionDir, { recursive: true, force: true });
			await fs.rm(downloads, { recursive: true, force: true });
			for (const profile of profiles) await fs.rm(profile, { recursive: true, force: true });
		}
	}
	async function launchBrowser(): Promise<RelayBrowser> {
		const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-profile-"));
		profiles.push(userDataDir);
		await Bun.write(
			path.join(userDataDir, "Default", "Preferences"),
			JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }),
		);
		const browser = await puppeteer.launch({
			executablePath: await ensureChromiumExecutable(),
			headless: true,
			// No launch limit of its own: Chromium's start or exit decides, and the test's timeout bounds a hang.
			timeout: 0,
			pipe: true,
			userDataDir,
			enableExtensions: [extensionDir, ...extensions],
			// The product's own argv, sandbox flags included: on a host that forbids unprivileged
			// user namespaces Chrome aborts at startup without them, though `chromiumAvailable`
			// (which launches with `--no-sandbox`) reported it usable.
			args: [
				...buildHeadlessLaunchArgs(DEFAULT_VIEWPORT),
				"--no-first-run",
				"--no-default-browser-check",
				"--use-mock-keychain",
			],
		});
		browsers.push(browser);
		const extensionId = await unpackedExtensionId(extensionDir);
		if (!extensionId) throw new Error("Missing relay extension directory");
		// A service worker is transient: it may start and stop before Puppeteer observes its target.
		// An extension page can wake it via runtime messaging and remains available for tab queries.
		const page = await browser.newPage();
		// Chrome registers an unpacked extension asynchronously after `Extensions.loadUnpacked`
		// returns; until then its pages fail with ERR_BLOCKED_BY_CLIENT. No CDP event marks
		// registration (the service worker target is transient), so poll the real browser.
		const deadline = Date.now() + 10_000;
		for (;;) {
			try {
				await page.goto(`chrome-extension://${extensionId}/options.html`);
				break;
			} catch (error) {
				if (!String(error).includes("ERR_BLOCKED_BY_CLIENT") || Date.now() > deadline) throw error;
				await Bun.sleep(50);
			}
		}
		// Puppeteer's `page.evaluate` lands in a context without the extension APIs; the page's
		// default context, which `Runtime.evaluate` targets, has them.
		const cdp = await page.createCDPSession();
		async function inExtension(expression: string): Promise<unknown> {
			const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
			});
			if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
			return result.value;
		}
		return { browser, inExtension };
	}
	try {
		for (const file of ["manifest.json", "options.html", "options.js"]) {
			await fs.copyFile(path.join(ASSETS, `${file}.txt`), path.join(extensionDir, file));
		}
		const background = await fs.readFile(path.join(ASSETS, "background.js.txt"), "utf8");
		const defaultPort = "var DEFAULT_PORT = 9224;";
		if (!background.includes(defaultPort)) throw new Error("Relay extension default port not found");
		// Point the disposable extension at this relay without deferring listener registration.
		await fs.writeFile(
			path.join(extensionDir, "background.js"),
			`const testRegisterDetach = chrome.debugger.onDetach.addListener.bind(chrome.debugger.onDetach);
chrome.debugger.onDetach.addListener = listener => {
	globalThis.testDebuggerDetach = listener;
	testRegisterDetach(listener);
};
const testRemoveTab = chrome.tabs.remove.bind(chrome.tabs);
chrome.tabs.remove = tabId => {
	if (globalThis.testRefuseRemoves > 0) {
		globalThis.testRefuseRemoves--;
		return Promise.reject(new Error("Tabs cannot be edited right now (user may be dragging a tab)."));
	}
	return testRemoveTab(tabId);
};
const testDebuggerAttach = chrome.debugger.attach.bind(chrome.debugger);
chrome.debugger.attach = (target, version) => {
	const refusal = globalThis.testRefuseAttach;
	if (refusal === undefined) return testDebuggerAttach(target, version);
	globalThis.testRefuseAttach = undefined;
	return Promise.reject(new Error(refusal));
};
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
	if (message.op === "refuseRemoves") {
		globalThis.testRefuseRemoves = message.count;
		respond({});
	} else if (message.op === "refuseAttach") {
		globalThis.testRefuseAttach = message.error;
		respond({});
	} else if (message.op === "dismissDebugger") {
		chrome.debugger.detach({ tabId: message.tabId }).then(() => {
			globalThis.testDebuggerDetach({ tabId: message.tabId }, "canceled_by_user");
			respond({});
		}, error => respond({ error: String(error) }));
		return true;
	}
});
// Gates a row arms by name: the next pass through the hooked step waits until the row releases it.
const testGates = new Map();
async function testGate(name, step) {
	const gate = testGates.get(name);
	if (!gate || gate.passed) return await step();
	gate.passed = true;
	gate.held.resolve();
	await gate.release.promise;
	try {
		return await step();
	} finally {
		gate.done.resolve();
	}
}
const testBuildHello = buildHello;
buildHello = async (...args) => {
	const hello = await testGate("snapshot", () => testBuildHello(...args));
	return await testGate("hello", async () => hello);
};
const testAttach = chrome.debugger.attach.bind(chrome.debugger);
chrome.debugger.attach = (target, version) => testGate("attach", () => testAttach(target, version));
const testTabsGet = chrome.tabs.get.bind(chrome.tabs);
chrome.tabs.get = tabId => {
	// Chrome reads the tab now; the gate holds its answer, as one that comes late.
	const read = testTabsGet(tabId);
	return testGate("tabsGet", () => read);
};
// The socket the worker opened last, and what its sockets sent once a gate was armed.
let testSocket = null;
const testSent = [];
const testSentWaiters = [];
const TestWebSocket = WebSocket;
WebSocket = class extends TestWebSocket {
	constructor(url) {
		super(url);
		testSocket = this;
	}
	send(data) {
		super.send(data);
		if (testGates.size === 0) return;
		testSent.push(data);
		for (const waiter of testSentWaiters) if (data.includes(waiter.text)) waiter.resolve();
	}
};
// Answers once the relay has read whatever the worker sent: it answers this ping only after reading that.
function testSynced(respond) {
	const socket = testSocket;
	socket.addEventListener("message", function pong(event) {
		if (!String(event.data).includes('"pong"')) return;
		socket.removeEventListener("message", pong);
		respond({});
	});
	socket.send(JSON.stringify({ t: "ping" }));
}
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
	if (message.op === "arm") {
		testGates.set(message.gate, {
			passed: false,
			held: Promise.withResolvers(),
			release: Promise.withResolvers(),
			done: Promise.withResolvers(),
		});
		respond({});
	} else if (message.op === "held") {
		testGates.get(message.gate).held.promise.then(() => respond({}));
		return true;
	} else if (message.op === "sent") {
		if (testSent.some(data => data.includes(message.text))) respond({});
		else testSentWaiters.push({ text: message.text, resolve: () => respond({}) });
		return true;
	} else if (message.op === "release") {
		testGates.get(message.gate).release.resolve();
		// The released step sends what it sends within this task.
		setTimeout(() => testSynced(respond));
		return true;
	} else if (message.op === "synced") {
		testSynced(respond);
		return true;
	} else if (message.op === "pass") {
		const gate = testGates.get(message.gate);
		gate.release.resolve();
		gate.done.promise.then(() => respond({}));
		return true;
	}
});
${background.replace(defaultPort, `var DEFAULT_PORT = ${port};`)}`,
		);
		const { browser, inExtension } = await launchBrowser();
		const cdpUrl = `http://127.0.0.1:${port}`;
		// Finish the extension hello before the native CDP client attaches to the sentinel.
		const outcome = await waitForRelayExtension(cdpUrl);
		if (outcome !== "ready") throw new Error(`Relay fixture handshake failed: ${outcome}`);
		return {
			browser,
			inExtension,
			server,
			cdpUrl,
			origin: `http://127.0.0.1:${pages.port}`,
			downloads,
			async heldDownload(index) {
				while (held.length <= index) await heldArrived.promise;
				return held[index]!;
			},
			launchBrowser,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

function chromeTabId(targetId: string): number {
	return Number(targetId.slice(targetId.lastIndexOf(".") + 1));
}

/** Chrome's own view of a tab (`{ active }`), or null once it is closed. */
async function chromeTab(fixture: RelayFixture, tabId: number): Promise<unknown> {
	return await fixture.inExtension(
		`chrome.tabs.query({}).then(tabs => { const tab = tabs.find(tab => tab.id === ${tabId}); return tab ? { active: tab.active } : null; })`,
	);
}

async function activeChromeTabUrl(fixture: RelayFixture): Promise<unknown> {
	return await fixture.inExtension(
		"chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(tabs => tabs[0]?.url)",
	);
}

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

describe.skipIf(!CHROMIUM_AVAILABLE)("relay tab ownership", () => {
	it("opens default relay tabs in the background and closes them, leaving borrowed pages open", async () => {
		const fixture = await launchRelayFixture();
		const human = await fixture.browser.newPage();
		const humanUrl = `${fixture.origin}/human`;
		await human.goto(humanUrl);
		await human.bringToFront();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const names = [`relay-first-${process.pid}`, `relay-second-${process.pid}`, `relay-borrowed-${process.pid}`];
		try {
			const first = await acquireTab(names[0]!, relay, { url: `${fixture.origin}/first`, timeoutMs: 15_000 });
			// An open that adopted the selected tab would have navigated it to the `url`.
			expect(human.url()).toBe(humanUrl);
			const second = await acquireTab(names[1]!, relay, { url: `${fixture.origin}/second`, timeoutMs: 15_000 });
			expect(first.tab.targetId).not.toBe(second.tab.targetId);
			expect(human.url()).toBe(humanUrl);
			expect(await human.title()).toBe("Human sentinel");
			// The user's tab stays selected; the owned tabs were created unselected.
			expect(await activeChromeTabUrl(fixture)).toBe(humanUrl);
			expect(await chromeTab(fixture, chromeTabId(first.tab.targetId))).toEqual({ active: false });

			const clicked = await runInTab(names[0]!, {
				code: "await tab.click('button'); return await tab.text('button');",
				timeoutMs: 10_000,
				session,
			});
			expect(clicked.returnValue).toBe("clicked");
			// Hover waits for a rendered frame, which a hidden tab never produces: this passes only while the
			// unselected tab is focus-emulated.
			const hovered = await runInTab(names[0]!, {
				code: "await tab.hover('#hover'); return await tab.text('#hover');",
				timeoutMs: 10_000,
				session,
			});
			expect(hovered.returnValue).toBe("hovered");
			// A screenshot of the unselected tab is captured in place: it never selects the tab.
			const shot = await runInTab(names[0]!, {
				code: "return typeof (await tab.screenshot());",
				timeoutMs: 10_000,
				session,
			});
			expect(shot.returnValue).toBe("string");
			expect(await activeChromeTabUrl(fixture)).toBe(humanUrl);
			expect(await chromeTab(fixture, chromeTabId(first.tab.targetId))).toEqual({ active: false });

			await releaseTab(names[0]!);
			expect(await chromeTab(fixture, chromeTabId(first.tab.targetId))).toBeNull();
			expect(await human.title()).toBe("Human sentinel");
			const surviving = await runInTab(names[1]!, { code: "return await tab.title();", timeoutMs: 10_000, session });
			expect(surviving.returnValue).toBe("Second");

			// `app.target` borrows the user's page; closing releases it without closing it.
			const borrowed = await acquireTab(names[2]!, relay, { target: "Human sentinel", timeoutMs: 15_000 });
			expect(borrowed.tab.targetId).not.toBe(first.tab.targetId);
			await releaseTab(names[2]!);
			expect(human.isClosed()).toBeFalse();
			expect(await human.title()).toBe("Human sentinel");
		} finally {
			for (const name of names) await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	it("opens a default tab in the browser of the tab omp used last, not the first selected one", async () => {
		const secondHello = Promise.withResolvers<void>();
		let hellos = 0;
		const fixture = await launchRelayFixture(message => {
			if (message === "extension connected" && ++hellos === 2) secondHello.resolve();
		});
		// The first browser shows the first selected tab, which a new tab would otherwise follow.
		const human = await fixture.browser.newPage();
		await human.goto(`${fixture.origin}/human`);
		await human.bringToFront();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const names = [
			`relay-near-human-${process.pid}`,
			`relay-near-other-${process.pid}`,
			`relay-near-own-${process.pid}`,
		];
		/** The browser a relay target id belongs to (`PAGE<browser>.<tab>`). */
		const browserOf = (targetId: string) => targetId.slice(4, targetId.lastIndexOf("."));
		try {
			// Borrowing waits until the relay lists the tab, so the first browser's selected tab is listed first.
			const inFirst = await acquireTab(names[0]!, relay, { target: "Human sentinel", timeoutMs: 15_000 });
			const other = await fixture.launchBrowser();
			// The relay announces a browser's tabs to connected clients only as they change after its hello.
			await secondHello.promise;
			await (await other.browser.newPage()).goto(`${fixture.origin}/first`);
			const inSecond = await acquireTab(names[1]!, relay, { target: "First", timeoutMs: 15_000 });
			expect(browserOf(inSecond.tab.targetId)).not.toBe(browserOf(inFirst.tab.targetId));
			const owned = await acquireTab(names[2]!, relay, { url: `${fixture.origin}/second`, timeoutMs: 15_000 });
			expect(browserOf(owned.tab.targetId)).toBe(browserOf(inSecond.tab.targetId));
		} finally {
			for (const name of names) await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	it("closes an owned tab Chrome refuses to close at first", async () => {
		const fixture = await launchRelayFixture();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const name = `relay-refused-close-${process.pid}`;
		try {
			const { tab } = await acquireTab(name, relay, { url: `${fixture.origin}/first`, timeoutMs: 15_000 });
			// A release sends two closes (the worker's, then the supervisor's by id); Chrome refuses the first two tries.
			await fixture.inExtension('chrome.runtime.sendMessage({ op: "refuseRemoves", count: 2 })');
			await releaseTab(name);
			// The close returned with the tab gone.
			expect(await chromeTab(fixture, chromeTabId(tab.targetId))).toBeNull();
		} finally {
			await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	it("leaves a persist tab open in the user's browser when its session ends and closes the others", async () => {
		const fixture = await launchRelayFixture();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const owner = `relay-session-${process.pid}`;
		const names = [`relay-persist-${process.pid}`, `relay-plain-${process.pid}`];
		try {
			const kept = await acquireTab(names[0]!, relay, {
				url: `${fixture.origin}/first`,
				timeoutMs: 15_000,
				ownerSessionId: owner,
				persist: true,
			});
			const closed = await acquireTab(names[1]!, relay, {
				url: `${fixture.origin}/second`,
				timeoutMs: 15_000,
				ownerSessionId: owner,
			});
			// What session dispose runs.
			expect(await releaseTabsForOwner(owner, { kill: true })).toBe(2);
			const keptTabId = chromeTabId(kept.tab.targetId);
			expect(await fixture.inExtension(`chrome.tabs.get(${keptTabId}).then(tab => tab.url)`)).toBe(
				`${fixture.origin}/first`,
			);
			expect(await chromeTab(fixture, chromeTabId(closed.tab.targetId))).toBeNull();
			expect(getTabsMapForTest().has(names[0]!)).toBeFalse();
		} finally {
			for (const name of names) await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	it("closes a persist tab whose close joins its session's end", async () => {
		const fixture = await launchRelayFixture();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const owner = `relay-joined-session-${process.pid}`;
		const name = `relay-joined-close-${process.pid}`;
		try {
			const { tab } = await acquireTab(name, relay, {
				url: `${fixture.origin}/first`,
				timeoutMs: 15_000,
				ownerSessionId: owner,
				persist: true,
			});
			const ending = releaseTabsForOwner(owner, { kill: true });
			expect(await releaseTab(name)).toBe(true);
			await ending;
			expect(await chromeTab(fixture, chromeTabId(tab.targetId))).toBeNull();
		} finally {
			await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	it("closes a persist tab when its close joins after the keep decision and browser disconnect", async () => {
		const fixture = await launchRelayFixture();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		if (!("browser" in relay)) throw new Error("Expected relay Chromium");
		const owner = `relay-late-session-${process.pid}`;
		const name = `relay-late-close-${process.pid}`;
		const disconnect = relay.browser.disconnect.bind(relay.browser);
		let closing: Promise<boolean> | undefined;
		try {
			const { tab } = await acquireTab(name, relay, {
				url: `${fixture.origin}/first`,
				timeoutMs: 15_000,
				ownerSessionId: owner,
				persist: true,
			});
			// releaseBrowser disconnects only after the supervisor has decided to keep the page.
			relay.browser.disconnect = () => {
				const disconnected = disconnect();
				closing = releaseTab(name);
				return disconnected;
			};
			await releaseTabsForOwner(owner, { kill: true });
			expect(closing).toBeDefined();
			expect(await closing).toBe(true);
			expect(await chromeTab(fixture, chromeTabId(tab.targetId))).toBeNull();
		} finally {
			relay.browser.disconnect = disconnect;
			await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	it("empties a password manager's menu only in the tab omp drives", async () => {
		// A stand-in password manager: a focused password field opens its inline menu, a chrome-extension:// frame in
		// a closed shadow root, the way 1Password draws it.
		const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-vault-"));
		await fs.writeFile(
			path.join(vaultDir, "manifest.json"),
			JSON.stringify({
				manifest_version: 3,
				name: "Stand-in vault",
				version: "1.0",
				content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["content.js"] }],
				web_accessible_resources: [{ resources: ["menu.html"], matches: ["http://127.0.0.1/*"] }],
			}),
		);
		await fs.writeFile(path.join(vaultDir, "menu.html"), "<button>Fill</button>");
		await fs.writeFile(
			path.join(vaultDir, "content.js"),
			`document.addEventListener("focusin", event => {
	if (event.target.type !== "password" || document.querySelector("vault-menu")) return;
	const host = document.createElement("vault-menu");
	const menu = document.createElement("iframe");
	menu.src = chrome.runtime.getURL("menu.html");
	host.attachShadow({ mode: "closed" }).append(menu);
	document.body.append(host);
});`,
		);
		const fixture = await launchRelayFixture(undefined, [vaultDir]);
		const menuOpen = (page: Page) => page.frames().some(frame => frame.url().startsWith("chrome-extension://"));
		const driven = await fixture.browser.newPage();
		await driven.goto(`${fixture.origin}/login?who=driven`);
		// The user's own tab has its menu open when omp connects.
		const user = await fixture.browser.newPage();
		await user.goto(`${fixture.origin}/login?who=user`);
		await user.focus("#pw");
		await user.waitForFrame(frame => frame.url().startsWith("chrome-extension://"));
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const name = `relay-vault-${process.pid}`;
		const fill = {
			code: "await tab.fill('#pw', 'secret'); return await tab.value('#pw');",
			timeoutMs: 10_000,
			session,
		};
		try {
			await acquireTab(name, relay, { target: "Login driven", timeoutMs: 20_000 });
			// Focusing the field opens the menu, and Chrome detaches omp from the tab during the call.
			await runInTab(name, fill).catch(() => undefined);
			expect((await runInTab(name, fill)).returnValue).toBe("secret");
			// The menu opened, and its frame was emptied.
			expect(await driven.$("vault-menu")).not.toBeNull();
			expect(menuOpen(driven)).toBeFalse();
			// Chrome refused the relay the user's tab too, yet its menu there is left alone.
			expect(menuOpen(user)).toBeTrue();
		} finally {
			await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
			await fs.rm(vaultDir, { recursive: true, force: true });
		}
	}, 60_000);
	it("closes an owned relay tab whose debugger the user dismissed", async () => {
		const detached = Promise.withResolvers<void>();
		let ownedTabId = 0;
		const fixture = await launchRelayFixture((message, data) => {
			if (message === "tab detached" && typeof data?.tabKey === "string" && data.tabKey.endsWith(`:${ownedTabId}`))
				detached.resolve();
		});
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const name = `relay-detached-${process.pid}`;
		const otherName = `relay-detached-other-${process.pid}`;
		try {
			const human = await fixture.browser.newPage();
			await human.goto(`${fixture.origin}/human`);
			const { tab: other } = await acquireTab(otherName, relay, {
				url: `${fixture.origin}/second`,
				timeoutMs: 20_000,
			});
			const { tab } = await acquireTab(name, relay, { url: `${fixture.origin}/first`, timeoutMs: 20_000 });
			ownedTabId = chromeTabId(tab.targetId);
			expect(fixture.server.bridge.listTargets().some(target => target.id === tab.targetId)).toBeTrue();
			// Replay the infobar dismissal through the extension's real listener.
			const result = await fixture.inExtension(
				`chrome.runtime.sendMessage({ op: "dismissDebugger", tabId: ${ownedTabId} })`,
			);
			expect(result).toEqual({});
			await detached.promise;
			expect(fixture.server.bridge.listTargets().some(target => target.id === tab.targetId)).toBeFalse();
			expect(await chromeTab(fixture, ownedTabId)).not.toBeNull();
			await releaseTab(name);
			expect(await chromeTab(fixture, ownedTabId)).toBeNull();
			expect(await chromeTab(fixture, chromeTabId(other.targetId))).not.toBeNull();
			expect(await human.title()).toBe("Human sentinel");
		} finally {
			await releaseTab(name).catch(() => undefined);
			await releaseTab(otherName).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	async function waitForDownload(name: string): Promise<BrowserDownload> {
		const result = await runInTab(name, {
			code: "return await tab.waitForDownload({ timeout: 10000 });",
			timeoutMs: 20_000,
			session,
		});
		return result.returnValue as BrowserDownload;
	}

	it("reports a relay tab's downloads, from its page and a cross-site frame, at the path Chrome saved them to", async () => {
		const fixture = await launchRelayFixture();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const name = `relay-download-${process.pid}`;
		try {
			await acquireTab(name, relay, { url: `${fixture.origin}/download`, timeoutMs: 15_000 });
			// Clicked before any wait: the tab tracks downloads from the moment it opens.
			await runInTab(name, { code: "await tab.click('#report');", timeoutMs: 20_000, session });
			const download = await waitForDownload(name);
			expect(download).toEqual({
				path: path.join(fixture.downloads, "report.csv"),
				suggestedFilename: "report.csv",
				url: `${fixture.origin}/report.csv`,
				bytes: 8,
			});
			expect(await Bun.file(download.path).text()).toBe("a,b\n1,2\n");

			await runInTab(name, {
				code: `await tab.goto(${JSON.stringify(`${fixture.origin}/framed`)}); await (await tab.frame('iframe')).click('#report');`,
				timeoutMs: 20_000,
				session,
			});
			const framed = await waitForDownload(name);
			expect(framed.url).toBe(`http://localhost:${new URL(fixture.origin).port}/report.csv`);
			expect(framed.path).toBe(path.join(fixture.downloads, "report (1).csv"));
			const listed = await runInTab(name, { code: "return await tab.downloads();", timeoutMs: 10_000, session });
			expect(listed.returnValue).toEqual([download, framed]);
		} finally {
			await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	it("reports each relay download's own file when a later download of the same URL finishes first", async () => {
		const fixture = await launchRelayFixture();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const name = `relay-download-held-${process.pid}`;
		try {
			await acquireTab(name, relay, { url: `${fixture.origin}/download`, timeoutMs: 15_000 });
			await runInTab(name, { code: "await tab.click('#held');", timeoutMs: 20_000, session });
			const first = await fixture.heldDownload(0);
			await runInTab(name, { code: "await tab.click('#held');", timeoutMs: 20_000, session });
			const second = await fixture.heldDownload(1);
			// Chrome names the first `held.csv` and the second `held (1).csv`; the second finishes first.
			second.resolve();
			const later = await waitForDownload(name);
			expect(later.path).toBe(path.join(fixture.downloads, "held (1).csv"));
			first.resolve();
			const earlier = await waitForDownload(name);
			expect(earlier.path).toBe(path.join(fixture.downloads, "held.csv"));
			expect(await Bun.file(earlier.path).text()).toBe("a,b\n1,2\n");
		} finally {
			await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("owned tab recovery", () => {
	it("keeps an owned target alive after a failed recovery init so a retry can adopt it", async () => {
		const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in launched)) throw new Error("Expected Chromium");
		const page = await launched.browser.newPage();
		await page.goto("data:text/html,<title>Recovery sentinel</title>");
		const target = page.target();
		if (!("_targetId" in target) || typeof target._targetId !== "string") throw new Error("Missing target ID");
		const payload: WorkerInitPayload = {
			mode: "attach",
			browserWSEndpoint: launched.wsEndpoint,
			safeDir: getPuppeteerDir(),
			uploadDir: "/tmp/omp-uploads-test",
			page: { kind: "owned", targetId: target._targetId },
			recover: true,
		};
		const downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-recovery-download-"));
		const blockedDownloadPath = path.join(downloadDir, "not-a-directory");
		await fs.writeFile(blockedDownloadPath, "existing file");
		const failed = startWorker({ ...payload, downloadsPath: blockedDownloadPath });
		let retried: TestWorker | undefined;
		try {
			expect((await failed.outcome).type).toBe("init-failed");
			expect(page.isClosed()).toBeFalse();
			retried = startWorker(payload);
			const ready = await retried.outcome;
			if (ready.type !== "ready") throw new Error("Expected the retry to adopt the owned target");
			expect(ready.info.targetId).toBe(target._targetId);
			await retried.close();
			retried = undefined;
			// Closing the worker that owns the page closes it. Ask Chrome: this connection's `page`
			// learns of the close only once its own target event arrives.
			const { targetInfos } = await launched.browser
				.target()
				.createCDPSession()
				.then(async session => {
					const targets = await session.send("Target.getTargets");
					await session.detach();
					return targets;
				});
			expect(targetInfos.map(info => info.targetId)).not.toContain(target._targetId);
		} finally {
			await retried?.close();
			await failed.close();
			await page.close().catch(() => undefined);
			await fs.rm(downloadDir, { recursive: true, force: true });
			await releaseBrowser(launched, { kill: true });
		}
	}, 30_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("relay extension redial", () => {
	/** Sends a test-only op to the fixture's service worker and waits for its answer. */
	const workerOp = (fixture: RelayFixture, message: Record<string, unknown>) =>
		fixture.inExtension(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
	/** Changes a relay setting, which makes the extension drop its socket and dial again. */
	const redial = (fixture: RelayFixture, token: string) =>
		fixture.inExtension(`chrome.storage.local.set({ token: ${JSON.stringify(token)} })`);
	/** Chrome's id of the fixture browser's tab at `/second`. */
	const secondTabId = (fixture: RelayFixture) =>
		fixture.inExtension(`chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url.endsWith("/second")).id)`);
	/** The relay's hellos: `next()` resolves at the first hello after the call. */
	function helloWatch() {
		let hello = Promise.withResolvers<void>();
		return {
			log(message: string) {
				if (message === "extension connected") hello.resolve();
			},
			next(): Promise<void> {
				hello = Promise.withResolvers<void>();
				return hello.promise;
			},
		};
	}
	/** A message the relay sends a CDP client, with the fields the rows read. */
	interface CdpMessage {
		id?: number;
		sessionId?: string;
		method?: string;
		params?: {
			sessionId?: string;
			targetId?: string;
			targetInfo?: { targetId: string };
			args?: Array<{ value?: unknown }>;
		};
		result?: { sessionId?: string };
		error?: { message: string };
	}
	interface RelayClient {
		/** Everything the relay sent this client, in order. */
		messages: CdpMessage[];
		/** Sends a command; resolves with the relay's reply. */
		call(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<CdpMessage>;
		close(): void;
	}
	/** A CDP client of the fixture's relay, in this process. */
	function relayClient(fixture: RelayFixture): RelayClient {
		const bridge = fixture.server.bridge;
		const messages: CdpMessage[] = [];
		const replies = new Map<number, (reply: CdpMessage) => void>();
		const connId = bridge.cdpConnected({
			send(text) {
				const message = JSON.parse(text) as CdpMessage;
				messages.push(message);
				if (message.id !== undefined) replies.get(message.id)?.(message);
			},
			close() {},
		});
		let lastId = 0;
		return {
			messages,
			call(method, params = {}, sessionId) {
				const id = ++lastId;
				const reply = Promise.withResolvers<CdpMessage>();
				replies.set(id, reply.resolve);
				bridge.cdpMessage(connId, JSON.stringify({ id, method, params, sessionId }));
				return reply.promise;
			},
			close: () => bridge.cdpClosed(connId),
		};
	}
	/** Attaches `client` to the page of Chrome's tab `tabId`; resolves with the page session. */
	async function attachPage(fixture: RelayFixture, client: RelayClient, tabId: number): Promise<string> {
		const target = fixture.server.bridge.listTargets().find(target => chromeTabId(target.id) === tabId);
		if (!target) throw new Error(`The relay lists no tab ${tabId}`);
		const reply = await client.call("Target.attachToTarget", { targetId: target.id, flatten: true });
		const sessionId = reply.result?.sessionId;
		if (sessionId === undefined) throw new Error(`Attach to tab ${tabId} failed: ${reply.error?.message}`);
		return sessionId;
	}

	// Predicted: fails at 9058ab9d and at 072a8e88; passes at the fix head. The extension sends the tab's close on its
	// new socket before that socket's hello, and the relay drops it; the hello, whose tab list was read before the
	// close, lists the tab, so the relay keeps listing a tab that is closed.
	it("forgets a tab closed while the extension's hello is on its way", async () => {
		const hellos = helloWatch();
		const fixture = await launchRelayFixture(hellos.log);
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = await secondTabId(fixture);
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "closed-tab");
			await workerOp(fixture, { op: "held", gate: "hello" });
			await page.close();
			await workerOp(fixture, { op: "sent", text: JSON.stringify({ t: "tabRemoved", tabId }) });
			const helloed = hellos.next();
			await workerOp(fixture, { op: "release", gate: "hello" });
			await helloed;
			expect(fixture.server.bridge.listTargets().map(target => target.url)).not.toContain(
				`${fixture.origin}/second`,
			);
		} finally {
			await fixture.close();
		}
	}, 60_000);

	// Predicted: fails at 67016335; passes at the fix head. The tab navigates and closes before the hello reads the tabs,
	// so the hello's tab list already shows it closed. The relay applies the tab's events after the hello anyway: the
	// navigation lists the closed tab again and announces it to the client, until the close removes it once more.
	it("applies only the tab events newer than the hello's tab list", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			await client.call("Target.setDiscoverTargets", { discover: true });
			const announcedBefore = client.messages.length;
			await workerOp(fixture, { op: "arm", gate: "snapshot" });
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "superseded");
			await workerOp(fixture, { op: "held", gate: "snapshot" });
			// Before the hello reads the tabs: the tab navigates, then closes.
			await page.goto(`${fixture.origin}/first`);
			await workerOp(fixture, {
				op: "sent",
				text: `{"t":"tabUpdated","tab":{"tabId":${tabId},"url":"${fixture.origin}/first"`,
			});
			await page.close();
			await workerOp(fixture, { op: "sent", text: JSON.stringify({ t: "tabRemoved", tabId }) });
			await workerOp(fixture, { op: "pass", gate: "snapshot" });
			await workerOp(fixture, { op: "held", gate: "hello" });
			// After it read them: a tab opens.
			const newer = `${fixture.origin}/login?who=newer`;
			await (await fixture.browser.newPage()).goto(newer);
			await workerOp(fixture, { op: "sent", text: `"url":"${newer}"` });
			await workerOp(fixture, { op: "release", gate: "hello" });
			const listed = fixture.server.bridge.listTargets().map(target => target.url);
			expect(listed).toContain(newer);
			expect(listed).not.toContain(`${fixture.origin}/first`);
			const announced = client.messages
				.slice(announcedBefore)
				.filter(message => message.method === "Target.targetCreated")
				.map(message => chromeTabId(message.params?.targetInfo?.targetId ?? ""));
			expect(announced).not.toContain(tabId);
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);

	// Predicted: fails at e9716ab7; passes at the fix head. The extension reports an activation from the answer of the
	// `chrome.tabs.get` it calls when the activation fires. The activation fires before the hello reads the tabs and the
	// answer comes after, so the extension counts the report as newer than the tab list, and the relay applies it, with
	// the tab's URL and title at the activation, over the navigation that followed the snapshot.
	it("drops an activation the hello's tab list already shows when its tab's answer comes late", async () => {
		const fixture = await launchRelayFixture();
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			// Another tab in front, so that this one can be activated.
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/first`);
			await workerOp(fixture, { op: "arm", gate: "snapshot" });
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await workerOp(fixture, { op: "arm", gate: "tabsGet" });
			await redial(fixture, "late-activation");
			await workerOp(fixture, { op: "held", gate: "snapshot" });
			// Before the hello reads the tabs: the tab is activated, and the extension asks Chrome for it.
			await fixture.inExtension(`chrome.tabs.update(${tabId}, { active: true }).then(() => undefined)`);
			await workerOp(fixture, { op: "held", gate: "tabsGet" });
			await workerOp(fixture, { op: "pass", gate: "snapshot" });
			await workerOp(fixture, { op: "held", gate: "hello" });
			// After it read them: the tab navigates.
			const newer = `${fixture.origin}/login?who=after`;
			await page.goto(newer);
			await workerOp(fixture, {
				op: "sent",
				text: `{"t":"tabUpdated","tab":{"tabId":${tabId},"url":"${newer}","title":"Login after"`,
			});
			// Only now does Chrome's answer about the activation come.
			await workerOp(fixture, { op: "pass", gate: "tabsGet" });
			await workerOp(fixture, { op: "release", gate: "hello" });
			const listed = fixture.server.bridge.listTargets().find(target => chromeTabId(target.id) === tabId);
			expect(listed).toMatchObject({ url: newer, title: "Login after" });
		} finally {
			await fixture.close();
		}
	}, 60_000);

	// Predicted: fails at 9058ab9d and at 072a8e88; passes at the fix head. The held hello belongs to a socket the
	// extension has replaced since; it goes out on the new socket after that socket's own hello, and its older tab list
	// drops the tab opened in between.
	it("keeps the tabs of the newest hello when a replaced socket's hello comes late", async () => {
		const hellos = helloWatch();
		const fixture = await launchRelayFixture(hellos.log);
		const listed = () => fixture.server.bridge.listTargets().map(target => target.url);
		try {
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "replaced");
			await workerOp(fixture, { op: "held", gate: "hello" });
			// Opened after the held hello read its tab list.
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/second`);
			const helloed = hellos.next();
			await redial(fixture, "replacing");
			await helloed;
			expect(listed()).toContain(`${fixture.origin}/second`);
			await workerOp(fixture, { op: "release", gate: "hello" });
			expect(listed()).toContain(`${fixture.origin}/second`);
		} finally {
			await fixture.close();
		}
	}, 60_000);

	// Predicted: fails at 9058ab9d and at 072a8e88; passes at the fix head. The relay's attach of the new tab dies with
	// the socket the extension drops. The relay takes the lost answer for Chrome's refusal and hides the tab, or, when
	// the new socket's hello comes first, leaves it announced and unattached; no later hello attaches it.
	it("attaches a tab whose attach was cut off by the extension's redial", async () => {
		const hellos = helloWatch();
		const fixture = await launchRelayFixture(hellos.log);
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const name = `relay-redial-attach-${process.pid}`;
		try {
			// The relay attaches each tab it announces for its auto-attaching client; the worker holds this one's attach.
			await workerOp(fixture, { op: "arm", gate: "attach" });
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/second`);
			await workerOp(fixture, { op: "held", gate: "attach" });
			const helloed = hellos.next();
			await redial(fixture, "cut-off");
			await helloed;
			const { tab } = await acquireTab(name, relay, { target: "Second", timeoutMs: 15_000 });
			expect(chromeTabId(tab.targetId)).toBe((await secondTabId(fixture)) as number);
		} finally {
			await workerOp(fixture, { op: "release", gate: "attach" }).catch(() => undefined);
			await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	// Predicted: fails at 67016335; passes at the fix head. The attach the old socket asked for goes through after the
	// new hello read the tab as unattached, so the relay's retry of the cut-off attach gets Chrome's "already attached"
	// answer for the extension's own attachment, which the relay records as Chrome refusing the tab, and hides it.
	it("adopts the attachment a cut-off attach made after the new hello read the tabs", async () => {
		const fixture = await launchRelayFixture();
		const relay = await acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		const name = `relay-late-attach-${process.pid}`;
		try {
			await workerOp(fixture, { op: "arm", gate: "attach" });
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/second`);
			await workerOp(fixture, { op: "held", gate: "attach" });
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "late-attach");
			await workerOp(fixture, { op: "held", gate: "hello" });
			// The old socket's attach goes through now, after the new hello read the tab as unattached.
			await workerOp(fixture, { op: "pass", gate: "attach" });
			// The new hello makes the relay retry the cut-off attach: let Chrome run it, then let the relay read what the
			// worker sent meanwhile.
			await workerOp(fixture, { op: "arm", gate: "attach" });
			await workerOp(fixture, { op: "release", gate: "hello" });
			await workerOp(fixture, { op: "held", gate: "attach" });
			await workerOp(fixture, { op: "pass", gate: "attach" });
			await workerOp(fixture, { op: "synced" });
			expect(fixture.server.bridge.listTargets().map(target => target.url)).toContain(`${fixture.origin}/second`);
			const { tab } = await acquireTab(name, relay, { target: "Second", timeoutMs: 15_000 });
			expect(chromeTabId(tab.targetId)).toBe((await secondTabId(fixture)) as number);
		} finally {
			await releaseTab(name).catch(() => undefined);
			await releaseBrowser(relay, { kill: false });
			await fixture.close();
		}
	}, 60_000);

	// Predicted: passes at the fix head. Control: `if (!ours) throw error;` removed from the extension's attach
	// (background.ts), so an attach Chrome refused answers success although the probe finds no attachment of the
	// extension's: the relay takes the tab as attached and keeps listing it, and the row fails.
	it("records Chrome's refusal of an attach on a tab the extension holds no debugger on", async () => {
		// Chrome lets another debugger share a tab with this extension (each fixture tab already has the test's own CDP
		// session), but another extension's page in a frame of the tab makes it refuse this extension's debugger there.
		const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-other-"));
		await fs.writeFile(
			path.join(otherDir, "manifest.json"),
			JSON.stringify({
				manifest_version: 3,
				name: "Other extension",
				version: "1.0",
				web_accessible_resources: [{ resources: ["frame.html"], matches: ["http://127.0.0.1/*"] }],
			}),
		);
		await fs.writeFile(path.join(otherDir, "frame.html"), "<p>Other</p>");
		const fixture = await launchRelayFixture(undefined, [otherDir]);
		const client = relayClient(fixture);
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const frameUrl = `chrome-extension://${await unpackedExtensionId(otherDir)}/frame.html`;
			await page.evaluate(
				`document.body.append(Object.assign(document.createElement("iframe"), { src: ${JSON.stringify(frameUrl)} }))`,
			);
			await page.waitForFrame(frame => frame.url() === frameUrl);
			const tabId = (await secondTabId(fixture)) as number;
			const target = fixture.server.bridge.listTargets().find(target => chromeTabId(target.id) === tabId);
			const reply = await client.call("Target.attachToTarget", { targetId: target?.id, flatten: true });
			expect(reply.error?.message).toMatch(FOREIGN_FRAME_REFUSAL);
			expect(fixture.server.bridge.listTargets().map(target => target.url)).not.toContain(
				`${fixture.origin}/second`,
			);
		} finally {
			client.close();
			await fixture.close();
			await fs.rm(otherDir, { recursive: true, force: true });
		}
	}, 60_000);

	// Predicted: fails at e9716ab7; passes at the fix head. The extension holds the tab, as when an attach its old
	// socket asked for went through after the new hello read the tab as unattached, and Chrome refuses the client's
	// attach for a reason other than that attachment. The extension's probe finds the attachment, and it answers
	// success: the relay takes the tab as attached, and Chrome's refusal is lost.
	it("keeps Chrome's refusal of an attach other than already attached on a tab the extension holds", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			const target = fixture.server.bridge.listTargets().find(target => chromeTabId(target.id) === tabId);
			const attach = () => client.call("Target.attachToTarget", { targetId: target?.id, flatten: true });
			await workerOp(fixture, { op: "arm", gate: "attach" });
			const cutOff = attach();
			await workerOp(fixture, { op: "held", gate: "attach" });
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "held-tab");
			await workerOp(fixture, { op: "held", gate: "hello" });
			// The old socket's attach goes through after the new hello read the tab as unattached.
			await workerOp(fixture, { op: "pass", gate: "attach" });
			expect((await cutOff).error?.message).toContain("relay extension socket lost");
			await workerOp(fixture, { op: "release", gate: "hello" });
			// A refusal this Chromium gives no tab here, such as one by policy.
			const refusal = "Cannot attach to this target.";
			await workerOp(fixture, { op: "refuseAttach", error: refusal });
			const reply = await attach();
			expect(reply.error?.message).toContain(refusal);
			expect(fixture.server.bridge.listTargets().map(target => target.url)).not.toContain(
				`${fixture.origin}/second`,
			);
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);

	// Predicted: fails at 67016335; passes at the fix head. The worker's debugger attachment outlives its socket. The
	// user ends it after the new hello's ownership probe, and the worker reports that on the new socket before the
	// hello; the relay drops the report and takes the hello's word that the tab is attached, so it keeps offering a tab
	// the user refused, and the client's session on it never ends.
	it("hears of a user detach sent while the extension's hello is on its way", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			const sessionId = await attachPage(fixture, client, tabId);
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "detached");
			await workerOp(fixture, { op: "held", gate: "hello" });
			expect(await workerOp(fixture, { op: "dismissDebugger", tabId })).toEqual({});
			await workerOp(fixture, { op: "sent", text: `{"t":"detached","tabId":${tabId},` });
			await workerOp(fixture, { op: "release", gate: "hello" });
			expect(fixture.server.bridge.listTargets().map(target => target.url)).not.toContain(
				`${fixture.origin}/second`,
			);
			const ended = client.messages.filter(
				message => message.method === "Target.detachedFromTarget" && message.params?.sessionId === sessionId,
			);
			expect(ended).toHaveLength(1);
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);

	// Predicted: fails at 67016335; passes at the fix head. The worker's debugger attachment outlives its socket, and
	// the page logs while the new socket's hello is on its way; the worker sends the event before the hello, and the
	// relay drops it, so the client whose session enabled Runtime never sees the log.
	it("passes on a page event sent while the extension's hello is on its way", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const sessionId = await attachPage(fixture, client, (await secondTabId(fixture)) as number);
			expect((await client.call("Runtime.enable", {}, sessionId)).error).toBeUndefined();
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "logged");
			await workerOp(fixture, { op: "held", gate: "hello" });
			const line = "logged while the hello is held";
			await page.evaluate(text => console.log(text), line);
			await workerOp(fixture, { op: "sent", text: line });
			await workerOp(fixture, { op: "release", gate: "hello" });
			const logged = client.messages
				.filter(message => message.sessionId === sessionId && message.method === "Runtime.consoleAPICalled")
				.map(message => message.params?.args?.[0]?.value);
			expect(logged).toContain(line);
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);

	// Predicted: fails at e9716ab7; passes at the fix head. The worker's debugger attachment outlives its socket; the
	// page logs on the new socket, then closes before the hello reads the tabs. The hello, whose tab list omits the
	// page, retires the client's target and session first, and the log, applied after it, finds no tab and is dropped.
	it("passes on a page event sent before the hello to the session of a tab that closes before the snapshot", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			const pageTarget = fixture.server.bridge.listTargets().find(target => chromeTabId(target.id) === tabId)?.id;
			const sessionId = await attachPage(fixture, client, tabId);
			expect((await client.call("Runtime.enable", {}, sessionId)).error).toBeUndefined();
			await client.call("Target.setDiscoverTargets", { discover: true });
			await workerOp(fixture, { op: "arm", gate: "snapshot" });
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "closed-logged");
			await workerOp(fixture, { op: "held", gate: "snapshot" });
			const line = "logged before the page closed";
			await page.evaluate(text => console.log(text), line);
			await workerOp(fixture, { op: "sent", text: line });
			await page.close();
			await workerOp(fixture, { op: "sent", text: JSON.stringify({ t: "tabRemoved", tabId }) });
			await workerOp(fixture, { op: "pass", gate: "snapshot" });
			await workerOp(fixture, { op: "held", gate: "hello" });
			await workerOp(fixture, { op: "release", gate: "hello" });
			const seen = client.messages.flatMap(message => {
				if (message.sessionId === sessionId && message.method === "Runtime.consoleAPICalled") {
					return message.params?.args?.[0]?.value === line ? ["log"] : [];
				}
				if (message.method === "Target.detachedFromTarget" && message.params?.sessionId === sessionId) {
					return ["session retired"];
				}
				if (message.method === "Target.targetDestroyed" && message.params?.targetId === pageTarget) {
					return ["target retired"];
				}
				return [];
			});
			expect(seen).toEqual(["log", "session retired", "target retired"]);
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);
});
