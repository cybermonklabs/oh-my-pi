import { afterAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BrowserDownload } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import {
	buildHeadlessLaunchArgs,
	closeLaunchedBrowser,
	DEFAULT_VIEWPORT,
	ensureChromiumExecutable,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { type BrowserHandle, acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import { unpackedExtensionId } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { waitForRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { FOREIGN_FRAME_REFUSAL, type TabSnapshot } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { type RelayServer, startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import type {
	WorkerInbound,
	WorkerInitPayload,
	WorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	type AcquireTabOptions,
	type AcquireTabResult,
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	releaseTabsForOwner,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import puppeteer, { Browser, Connection, type Page, type Protocol } from "puppeteer-core";
import { type FixtureRelayExtension, prepareRelayExtension } from "./browser-relay-fixture";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const tempDirs: string[] = [];
afterAll(async () => {
	await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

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
	/**
	 * The relay closes the first browser's current extension link, as when it drops one; resolves once the relay heard
	 * the close, with the number of links the relay has seen. The native host links again by itself, and the worker
	 * says hello on the new link.
	 */
	closeLink(): Promise<{ closed: true; sequence: number }>;
	/** Extension links the relay has seen so far. */
	links(): number;
	close(): Promise<void>;
}

const PAGES: Record<string, (url: URL) => string> = {
	"/first": () =>
		`<title>First</title><button onclick="this.textContent='clicked'">First</button><p id="hover" onmouseover="this.textContent='hovered'">Hover</p>`,
	"/second": () => "<title>Second</title><button>Second</button>",
	"/login": url =>
		`<title>Login ${url.searchParams.get("who")}</title><form onsubmit="event.preventDefault(); document.title = 'Signed in'"><input id="pw" type="password"><button id="go">Log in</button></form>`,
	"/download": () =>
		`<title>Download</title><a id="report" href="/report.csv">Report</a><a id="held" href="/held.csv">Held</a><a id="popup" href="/report.csv" target="_blank">Popup</a><a id="pdf" href="/statement.pdf">Statement</a>`,
	// Another site (localhost, not 127.0.0.1), so Chrome runs the frame in its own process and session.
	"/framed": url => `<title>Framed</title><iframe src="http://localhost:${url.port}/download"></iframe>`,
};

/** A one-page PDF Chrome's viewer opens. */
const PDF =
	"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";

/**
 * The test-only prelude of the fixture's service worker, which runs ahead of the real worker script. A programmatic
 * debugger detach does not fire `onDetach`, so `dismissDebugger` calls the listener with `reason` (default
 * `canceled_by_user`). `refuseRemoves` makes that many `chrome.tabs.remove` calls reject first, and `refuseAttach`
 * makes the next `chrome.debugger.attach` reject with that error, as Chrome's refusals do.
 *
 * The worker is one bundled script, so its own functions are out of reach: the gates hook Chrome's APIs. A row arms a
 * gate (`arm`) to hold the worker's next hello before it reads the tabs (`snapshot`: its `chrome.tabs.query({})`) or
 * once it is built (`hello`: after the tab list was read and its ownership probe answered, before it goes out, so the
 * worker's own link check still runs after the hold), its next debugger attach call (`attach`), or an API answer
 * (`tabsGet`, `tabsCreate`, `attachAnswer`). `held` waits until the step reaches the gate; the create and attach
 * answer gates wait for Chrome's success first. `release` lets it go and returns once the relay has read whatever the
 * worker sent, which it shows by answering a side-panel call, as it does only on a link whose hello it has read;
 * `synced` returns so for whatever the worker has sent so far, and `pass` lets a gate go and returns once the step
 * has finished. `sent` waits until the worker has sent a message containing `text` since a gate was armed.
 * `injectHello` sends, on the worker's native port, a hello built as the worker builds one, with tab `discardedTabId`
 * marked discarded, which Chrome did not do, then returns as `synced` does; it answers `{ error }` if the tab is not
 * listed. `connectAgain` runs the worker's keepalive alarm, which connects the relay; `connectionCounts` reports the
 * native ports the worker opened and the hellos it sent; `initializationChanged` waits for the worker's first write of
 * its instance id. With `holdStartup`, `snapshot` and `hello` start armed.
 */
function testBackground(holdStartup: boolean): string {
	return `const testRegisterDetach = chrome.debugger.onDetach.addListener.bind(chrome.debugger.onDetach);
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
			globalThis.testDebuggerDetach({ tabId: message.tabId }, message.reason ?? "canceled_by_user");
			respond({});
		}, error => respond({ error: String(error) }));
		return true;
	}
});
// Gates a row arms by name: the next pass through the hooked step waits until the row releases it.
const testGates = new Map();
function testArm(name, repeat = false) {
	testGates.set(name, {
		passed: false,
		repeat,
		held: Promise.withResolvers(),
		release: Promise.withResolvers(),
		done: Promise.withResolvers(),
	});
}
async function testGate(name, step) {
	const gate = testGates.get(name);
	if (!gate || (gate.passed && !gate.repeat)) return await step();
	gate.passed = true;
	gate.held.resolve();
	await gate.release.promise;
	try {
		return await step();
	} finally {
		gate.done.resolve();
	}
}
if (${holdStartup}) {
	testArm("snapshot");
	testArm("hello");
}
// The hello reads every tab, then which attached tabs this extension debugs (its probes), then goes out. The snapshot
// gate holds the tab read; the hello gate holds what follows the probes, which run first and are answered from here.
let testSnapshotRead = Promise.resolve();
let testProbes = new Map();
const testTabsQuery = chrome.tabs.query.bind(chrome.tabs);
chrome.tabs.query = (query, ...rest) => {
	if (rest.length > 0 || !query || typeof query !== "object" || Object.keys(query).length > 0) {
		return testTabsQuery(query, ...rest);
	}
	const read = testGate("snapshot", () => testTabsQuery(query));
	testSnapshotRead = read.then(() => undefined, () => undefined);
	return read;
};
const testSendCommand = chrome.debugger.sendCommand.bind(chrome.debugger);
chrome.debugger.sendCommand = (target, method, params) => {
	const probe =
		method === "Target.getTargetInfo" && params === undefined && target.sessionId === undefined
			? testProbes.get(target.tabId)
			: undefined;
	if (!probe) return testSendCommand(target, method, params);
	testProbes.delete(target.tabId);
	return probe;
};
const testGetTargets = chrome.debugger.getTargets.bind(chrome.debugger);
chrome.debugger.getTargets = async () => {
	await testSnapshotRead;
	const targets = await testGetTargets();
	const probes = new Map();
	for (const target of targets) {
		if (!target.attached || target.tabId === undefined) continue;
		const probe = testSendCommand({ tabId: target.tabId }, "Target.getTargetInfo");
		probe.catch(() => undefined);
		probes.set(target.tabId, probe);
	}
	await Promise.all([...probes.values()].map(probe => probe.catch(() => undefined)));
	testProbes = probes;
	return await testGate("hello", async () => targets);
};
const testAttach = chrome.debugger.attach.bind(chrome.debugger);
chrome.debugger.attach = (target, version) => testGate("attach", async () => {
	const answer = await testAttach(target, version);
	return await testGate("attachAnswer", async () => answer);
});
const testTabsGet = chrome.tabs.get.bind(chrome.tabs);
chrome.tabs.get = tabId => {
	// Chrome reads the tab now; the gate holds its answer, as one that comes late.
	const read = testTabsGet(tabId);
	return testGate("tabsGet", () => read);
};
const testTabsCreate = chrome.tabs.create.bind(chrome.tabs);
chrome.tabs.create = async options => {
	const answer = await testTabsCreate(options);
	return await testGate("tabsCreate", async () => answer);
};
const testRegisterAlarm = chrome.alarms.onAlarm.addListener.bind(chrome.alarms.onAlarm);
chrome.alarms.onAlarm.addListener = listener => {
	globalThis.testAlarm = listener;
	testRegisterAlarm(listener);
};
const testInitialized = Promise.withResolvers();
chrome.storage.onChanged.addListener((changes, area) => {
	if (area === "local" && "relayInstanceId" in changes) testInitialized.resolve();
});
// The worker's native ports, the relay lines they carried, and the side-panel calls that sync with the relay.
let testPort = null;
let testPorts = 0;
let testLinkTabEvents = 0;
const testHellos = [];
const testSent = [];
const testSentWaiters = [];
const testCalls = new Map();
let testCallSeq = 1000000;
const testConnectNative = chrome.runtime.connectNative.bind(chrome.runtime);
chrome.runtime.connectNative = name => {
	const port = testConnectNative(name);
	testPorts++;
	testPort = port;
	port.onMessage.addListener(message => {
		if (message.t === "linked") testLinkTabEvents = 0;
		if (message.t !== "relay") return;
		const reply = JSON.parse(message.line);
		const answered = reply.t === "callResult" ? testCalls.get(reply.id) : undefined;
		if (!answered) return;
		testCalls.delete(reply.id);
		answered();
	});
	return {
		name: port.name,
		onMessage: port.onMessage,
		onDisconnect: port.onDisconnect,
		disconnect: () => port.disconnect(),
		postMessage(message) {
			port.postMessage(message);
			if (message.t !== "relay") return;
			const kind = JSON.parse(message.line).t;
			if (kind === "hello") testHellos.push(message.line);
			if (kind === "tabCreated" || kind === "tabUpdated" || kind === "tabRemoved") testLinkTabEvents++;
			if (testGates.size === 0) return;
			testSent.push(message.line);
			for (const waiter of testSentWaiters.splice(0)) {
				if (message.line.includes(waiter.text)) waiter.resolve();
				else testSentWaiters.push(waiter);
			}
		},
	};
};
// Answers once the relay has read whatever the worker sent: it answers this call only after reading that.
function testSynced(respond) {
	const id = ++testCallSeq;
	testCalls.set(id, () => respond({}));
	testPort.postMessage({ t: "relay", line: JSON.stringify({ t: "call", id, call: { op: "pastSessions", cwds: [] } }) });
}
// A hello as the worker builds one now, with the instance and capability fields of its last hello.
async function testHello(discardedTabId) {
	const last = testHellos.at(-1);
	if (!last) return { error: "the worker sent no hello yet" };
	let counted = 0;
	const [tabs, targets] = await Promise.all([
		testTabsQuery({}).then(tabs => {
			counted = testLinkTabEvents;
			return tabs;
		}),
		testGetTargets(),
	]);
	const snapshots = tabs.filter(tab => tab.id !== undefined).map(tab => ({
		tabId: tab.id,
		url: tab.url ?? tab.pendingUrl ?? "",
		title: tab.title ?? "",
		active: tab.active,
		discarded: tab.discarded === true,
		windowId: tab.windowId,
		pinned: tab.pinned,
		groupId: tab.groupId,
		...(tab.openerTabId === undefined ? {} : { openerTabId: tab.openerTabId }),
		...(tab.status === undefined ? {} : { status: tab.status }),
	}));
	const listed = snapshots.find(tab => tab.tabId === discardedTabId);
	if (!listed) return { error: "the hello lists no tab " + discardedTabId };
	listed.discarded = true;
	const attachedTabIds = [];
	for (const target of targets) {
		if (!target.attached || target.tabId === undefined) continue;
		const ours = await testSendCommand({ tabId: target.tabId }, "Target.getTargetInfo").then(() => true, () => false);
		if (ours) attachedTabIds.push(target.tabId);
	}
	return { ...JSON.parse(last), tabs: snapshots, attachedTabIds, tabEventsBeforeSnapshot: counted };
}
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
	if (message.op === "arm") {
		testArm(message.gate, Boolean(message.repeat));
		respond({});
	} else if (message.op === "connectAgain") {
		globalThis.testAlarm?.({ name: "omp-relay-keepalive" });
		respond({});
	} else if (message.op === "initializationChanged") {
		testInitialized.promise.then(() => respond({}));
		return true;
	} else if (message.op === "connectionCounts") {
		respond({ ports: testPorts, hellos: testHellos.length });
	} else if (message.op === "held") {
		testGates.get(message.gate).held.promise.then(() => respond({}));
		return true;
	} else if (message.op === "sent") {
		if (testSent.some(line => line.includes(message.text))) respond({});
		else testSentWaiters.push({ text: message.text, resolve: () => respond({}) });
		return true;
	} else if (message.op === "release") {
		testGates.get(message.gate).release.resolve();
		// The released step sends what it sends within this task. A worker's first hello does not: it first reads and
		// writes its instance id and browser run in storage, and the relay drops a call that comes before a hello.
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
	} else if (message.op === "injectHello") {
		testHello(message.discardedTabId).then(hello => {
			if ("error" in hello) return respond(hello);
			testPort.postMessage({ t: "relay", line: JSON.stringify(hello) });
			testSynced(respond);
		}, error => respond({ error: String(error) }));
		return true;
	}
});
`;
}

/**
 * Headless Chromium running the real relay extension, and any `extensions` beside it, against a relay on a free
 * port, plus a loopback site. The worker's test prelude ({@link testBackground}) controls it. With `holdStartup`, the
 * fixture returns before the extension's first hello, which `snapshot` and `hello` hold.
 */
async function launchRelayFixture(
	log?: (message: string, data?: Record<string, unknown>) => void,
	extensions: string[] = [],
	holdStartup = false,
): Promise<RelayFixture> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-isolation-"));
	const server = startRelayServer({
		port: 0,
		group: false,
		log,
		installRegistryFile: path.join(root, "omp", "installs.json"),
	});
	// The extension links the relay sees, so a row can close the current one as the relay would. A row's own in-process
	// peer sockets count too, but only a link still open is ever closed.
	const links: RelaySocket[] = [];
	const ended = new WeakSet<RelaySocket>();
	const closing = new Map<RelaySocket, PromiseWithResolvers<void>>();
	const extConnected = server.bridge.extConnected.bind(server.bridge);
	server.bridge.extConnected = (socket, extensionId) => {
		links.push(socket);
		extConnected(socket, extensionId);
	};
	const extClosed = server.bridge.extClosed.bind(server.bridge);
	server.bridge.extClosed = socket => {
		extClosed(socket);
		ended.add(socket);
		closing.get(socket)?.resolve();
	};
	let install: FixtureRelayExtension;
	// Every fixture browser saves downloads here, as the user's Chrome would its own folder (real names, " (1)" on a clash).
	const downloads = await fs.realpath(await fs.mkdtemp(path.join(root, "downloads-")));
	const held: Array<PromiseWithResolvers<void>> = [];
	let heldArrived = Promise.withResolvers<void>();
	const csv = (name: string, body: string | ReadableStream<Uint8Array>) =>
		new Response(body, {
			headers: { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename="${name}"` },
		});
	const pages = Bun.serve({
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/report.csv") return csv("report.csv", "a,b\n1,2\n");
			if (url.pathname === "/statement.pdf") {
				return new Response(PDF, { headers: { "Content-Type": "application/pdf" } });
			}
			if (url.pathname === "/held.csv") {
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
				return csv("held.csv", body);
			}
			const html = PAGES[url.pathname]?.(url) ?? "<title>Human sentinel</title><h1>Keep me</h1>";
			return new Response(html, { headers: { "Content-Type": "text/html" } });
		},
	});
	const browsers: Browser[] = [];
	async function close() {
		// A failed test may leave a held download open; end it so the browser and server can stop.
		for (const release of held) release.resolve();
		try {
			await Promise.all(browsers.map(browser => closeLaunchedBrowser({ browser })));
		} finally {
			server.stop();
			pages.stop(true);
			await install?.dispose();
			await fs.rm(root, { recursive: true, force: true });
		}
	}
	async function launchBrowser(): Promise<RelayBrowser> {
		const userDataDir = await fs.mkdtemp(path.join(root, "profile-"));
		await install.configureProfile(userDataDir);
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
			enableExtensions: true,
			env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "omp") },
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
		// Puppeteer's `enableExtensions` list does not wait for its installs, so a page could load before a stand-in
		// vault's content script is registered.
		for (const extension of [install.dir, ...extensions]) await browser.installExtension(extension);
		// A service worker is transient: it may start and stop before Puppeteer observes its target.
		// An extension page can wake it via runtime messaging and remains available for tab queries.
		const page = await browser.newPage();
		// Chrome registers an unpacked extension asynchronously after `Extensions.loadUnpacked`
		// returns; until then its pages fail with ERR_BLOCKED_BY_CLIENT. No CDP event marks
		// registration (the service worker target is transient), so poll the real browser.
		const deadline = Date.now() + 10_000;
		for (;;) {
			try {
				// This shipped document listens for GIF requests but doesn't open a panel or start a chat.
				await page.goto(`chrome-extension://${install.id}/offscreen.html`);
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
		install = await prepareRelayExtension(root, server.port);
		const backgroundPath = path.join(install.dir, "background.js");
		await Bun.write(backgroundPath, testBackground(holdStartup) + (await Bun.file(backgroundPath).text()));
		const { browser, inExtension } = await launchBrowser();
		const cdpUrl = `http://127.0.0.1:${server.port}`;
		// Finish the extension hello before the native CDP client attaches to the sentinel.
		if (!holdStartup) {
			const outcome = await waitForRelayExtension(cdpUrl);
			if (outcome !== "ready") throw new Error(`Relay fixture handshake failed: ${outcome}`);
		}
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
			async closeLink() {
				const link = links.findLast(link => !ended.has(link));
				if (!link) throw new Error("The relay has no extension link to close");
				const closed = Promise.withResolvers<void>();
				closing.set(link, closed);
				link.close();
				await closed.promise;
				return { closed: true, sequence: links.length };
			},
			links: () => links.length,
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

/** Sends a test-only op to the fixture's service worker and waits for its answer. */
const workerOp = (fixture: RelayBrowser, message: Record<string, unknown>) =>
	fixture.inExtension(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);

/** Holds only the acquiring connection's root discovery and subsequent public CDP frames. */
function holdOfflineDiscovery(fixture: RelayFixture) {
	const bridge = fixture.server.bridge;
	const connected = bridge.cdpConnected;
	const message = bridge.cdpMessage;
	const closed = bridge.extClosed;
	const discovery = Promise.withResolvers<void>();
	const offline = Promise.withResolvers<void>();
	const configured = Promise.withResolvers<void>();
	const fifo: Array<{ conn: number; raw: string }> = [];
	let acquiring: number | undefined;
	let discoverId: number | undefined;
	let autoAttachId: number | undefined;
	const replied = new Set<number>();
	const offlineReplies: Array<{ id: number; ready: boolean; result: unknown; error: unknown }> = [];
	let holding = true;
	let restored = false;
	function observe(conn: number, raw: string) {
		if (restored || conn !== acquiring) return;
		const reply = JSON.parse(raw) as { id?: number; error?: unknown; result?: unknown };
		if (reply.id !== discoverId && reply.id !== autoAttachId) return;
		if (reply.id !== undefined) {
			offlineReplies.push({ id: reply.id, ready: bridge.ready, result: reply.result, error: reply.error });
			replied.add(reply.id);
		}
		if (
			discoverId !== undefined &&
			autoAttachId !== undefined &&
			replied.has(discoverId) &&
			replied.has(autoAttachId)
		) {
			configured.resolve();
		}
	}
	bridge.cdpConnected = (socket, claim) => {
		let conn = 0;
		conn = connected.call(
			bridge,
			{
				send(raw) {
					observe(conn, raw);
					socket.send(raw);
				},
				close() {
					socket.close();
				},
			},
			claim,
		);
		return conn;
	};
	function forward(conn: number, raw: string) {
		const command = JSON.parse(raw) as { id?: number; method?: string; sessionId?: string };
		if (conn === acquiring && !command.sessionId && command.method === "Target.setAutoAttach") {
			autoAttachId = command.id;
		}
		message.call(bridge, conn, raw);
	}
	bridge.cdpMessage = (conn, raw) => {
		const command = JSON.parse(raw) as { id?: number; method?: string; sessionId?: string };
		if (acquiring === undefined && !command.sessionId && command.method === "Target.setDiscoverTargets") {
			acquiring = conn;
			discoverId = command.id;
			discovery.resolve();
		}
		if (holding && conn === acquiring) fifo.push({ conn, raw });
		else forward(conn, raw);
	};
	bridge.extClosed = socket => {
		closed.call(bridge, socket);
		if (acquiring !== undefined && !bridge.ready) offline.resolve();
	};
	return {
		discovery: discovery.promise,
		offline: offline.promise,
		configured: configured.promise,
		assertConfigured() {
			expect(offlineReplies).toHaveLength(2);
			for (const reply of offlineReplies) {
				expect(reply.ready).toBeFalse();
				expect(reply.error).toBeUndefined();
				expect(reply.result).toEqual({});
			}
		},
		async forwardOffline() {
			expect(acquiring).toBeDefined();
			expect(bridge.ready).toBeFalse();
			for (;;) {
				const frame = fifo.shift();
				if (!frame) break;
				expect(bridge.ready).toBeFalse();
				forward(frame.conn, frame.raw);
				for (let hop = 0; hop < 12; hop++) await Promise.resolve();
			}
			holding = false;
		},
		restore() {
			restored = true;
			bridge.cdpConnected = connected;
			bridge.cdpMessage = message;
			bridge.extClosed = closed;
			for (const frame of fifo.splice(0)) message.call(bridge, frame.conn, frame.raw);
		},
	};
}

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

function run(name: string, code: string, timeoutMs = 10_000) {
	return runInTab(name, { code, timeoutMs, session });
}

interface RelayCase {
	fixture: RelayFixture;
	/** The relay browser handle, acquired on first use. */
	connect(): Promise<BrowserHandle>;
	/** Opens tab `relay-<label>-<pid>`; a `url` is a path on the fixture site. Released when the test ends. */
	open(
		label: string,
		options: Omit<AcquireTabOptions, "timeoutMs"> & { timeoutMs?: number },
	): Promise<AcquireTabResult & { name: string }>;
	/** Chrome's own view of a tab (`{ active }`), or null once it is closed. */
	chromeTab(tabId: number): Promise<unknown>;
}

/** Runs `body` against a fresh relay fixture, releasing every tab it opened and the relay handle afterwards. */
async function withRelay(
	body: (relay: RelayCase) => Promise<void>,
	log?: (message: string, data?: Record<string, unknown>) => void,
	extensions?: string[],
): Promise<void> {
	const fixture = await launchRelayFixture(log, extensions);
	let handle: Promise<BrowserHandle> | undefined;
	const connect = () => {
		handle ??= acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		return handle;
	};
	const names: string[] = [];
	try {
		await body({
			fixture,
			connect,
			async open(label, { url, ...options }) {
				const name = `relay-${label}-${process.pid}`;
				names.push(name);
				const opened = await acquireTab(name, await connect(), {
					timeoutMs: 15_000,
					...options,
					url: url && `${fixture.origin}${url}`,
				});
				return { ...opened, name };
			},
			chromeTab: tabId => chromeTab(fixture, tabId),
		});
	} finally {
		for (const name of names) await releaseTab(name).catch(() => undefined);
		if (handle) await releaseBrowser(await handle, { kill: false });
		await fixture.close();
	}
}

/**
 * A stand-in password manager running `contentScript` on the fixture site, which may draw its `menu.html` and
 * `notification.html` into the page as chrome-extension:// frames.
 */
async function writeStandInVault(contentScript: string): Promise<{ vaultDir: string; vaultId: string }> {
	const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-vault-"));
	tempDirs.push(vaultDir);
	const files: Record<string, string> = {
		"manifest.json": JSON.stringify({
			manifest_version: 3,
			name: "Stand-in vault",
			version: "1.0",
			content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["content.js"], run_at: "document_start" }],
			web_accessible_resources: [{ resources: ["menu.html", "notification.html"], matches: ["http://127.0.0.1/*"] }],
		}),
		"menu.html": "<button>Fill</button>",
		"notification.html": "<title>Vault: save login</title><h3>Save login?</h3><button>Save</button>",
		// A page the vault does not expose to sites, so no site can frame it.
		"private.html": "<title>Vault private</title>",
		"content.js": contentScript,
	};
	for (const file in files) await Bun.write(path.join(vaultDir, file), files[file]!);
	const vaultId = await unpackedExtensionId(vaultDir);
	if (!vaultId) throw new Error("Missing stand-in vault directory");
	return { vaultDir, vaultId };
}

/** The text a call showed the agent, or the error it failed with. */
const shown = (result: { displays: Array<{ type: string; text?: string }> }) =>
	result.displays.map(display => display.text ?? "").join("\n");

/** How often `text` holds `part`. */
const occurrences = (text: string, part: string) => text.split(part).length - 1;

/**
 * What the calls on tab `name` showed, starting with what `told` holds so far, until one names `extensionId` and then
 * one more: the relay reports what it hid while the calls go on, so a later call may carry it. At most 20 more calls.
 */
async function untilNamed(name: string, extensionId: string, ...told: string[]): Promise<string[]> {
	for (let call = 0; call < 20 && !told.some(text => text.includes(extensionId)); call++) {
		told.push(shown(await run(name, "return await tab.title();")));
	}
	told.push(shown(await run(name, "return await tab.title();")));
	return told;
}

/** The iframes in `page`, closed shadow roots included, that the relay emptied: they carry its blank `srcdoc`. */
async function emptiedFrames(page: Page): Promise<number> {
	const cdp = await page.createCDPSession();
	try {
		const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
		let count = 0;
		const visit = (node: Protocol.DOM.Node) => {
			if (node.nodeName === "IFRAME" && node.attributes?.some((name, i) => i % 2 === 0 && name === "srcdoc"))
				count++;
			for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) visit(child);
		};
		visit(root);
		return count;
	} finally {
		await cdp.detach();
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("relay tab ownership", () => {
	it("keeps another connection's cross-site frame alive when a page disables auto-attach", async () => {
		await withRelay(async ({ fixture }) => {
			const source = await fixture.browser.newPage();
			await source.goto(`${fixture.origin}/framed`);
			const first = await puppeteer.connect({ browserURL: fixture.cdpUrl });
			const second = await puppeteer.connect({ browserURL: fixture.cdpUrl });
			try {
				const firstPage = (await first.pages()).find(page => page.url() === source.url())!;
				const secondPage = (await second.pages()).find(page => page.url() === source.url())!;
				const frame = secondPage.frames().find(frame => frame.parentFrame())!;
				const frameTitle = () =>
					frame.client.send("Runtime.evaluate", { expression: "document.title", returnByValue: true });
				expect(await frameTitle()).toMatchObject({ result: { value: "Download" } });
				const detached: string[] = [];
				secondPage.mainFrame().client.on("Target.detachedFromTarget", event => detached.push(event.sessionId));

				await firstPage.mainFrame().client.send("Target.setAutoAttach", {
					autoAttach: false,
					waitForDebuggerOnStart: false,
					flatten: true,
				});
				// A command on the surviving child proves Chrome did not tear down its shared session.
				expect(await frameTitle()).toMatchObject({ result: { value: "Download" } });
				expect(detached).toEqual([]);
			} finally {
				await first.disconnect();
				await second.disconnect();
			}
		});
	});

	it("opens default relay tabs in the background and closes them, leaving borrowed pages open", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const human = await fixture.browser.newPage();
			const humanUrl = `${fixture.origin}/human`;
			await human.goto(humanUrl);
			await human.bringToFront();
			const activeUrl = () =>
				fixture.inExtension(
					"chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(tabs => tabs[0]?.url)",
				);
			const first = await open("first", { url: "/first" });
			// An open that adopted the selected tab would have navigated it to the `url`.
			expect(human.url()).toBe(humanUrl);
			const second = await open("second", { url: "/second" });
			expect(first.tab.targetId).not.toBe(second.tab.targetId);
			expect(human.url()).toBe(humanUrl);
			expect(await human.title()).toBe("Human sentinel");
			const firstId = chromeTabId(first.tab.targetId);
			const expectUnselected = async () => {
				// The user's tab stays selected; the owned tabs were created unselected.
				expect(await activeUrl()).toBe(humanUrl);
				expect(await chromeTab(firstId)).toEqual({ active: false });
			};
			await expectUnselected();

			expect(
				(await run(first.name, "await tab.click('button'); return await tab.text('button');")).returnValue,
			).toBe("clicked");
			// Hover waits for a rendered frame, which a hidden tab never produces: this passes only while the
			// unselected tab is focus-emulated.
			expect(
				(await run(first.name, "await tab.hover('#hover'); return await tab.text('#hover');")).returnValue,
			).toBe("hovered");
			// A screenshot of the unselected tab is captured in place: it never selects the tab.
			expect((await run(first.name, "return typeof (await tab.screenshot());")).returnValue).toBe("string");
			await expectUnselected();

			await releaseTab(first.name);
			expect(await chromeTab(firstId)).toBeNull();
			expect(await human.title()).toBe("Human sentinel");
			expect((await run(second.name, "return await tab.title();")).returnValue).toBe("Second");

			// `target` borrows the user's page; closing releases it without closing it.
			const borrowed = await open("borrowed", { target: "Human sentinel" });
			expect(borrowed.tab.targetId).not.toBe(first.tab.targetId);
			await releaseTab(borrowed.name);
			expect(human.isClosed()).toBeFalse();
			expect(await human.title()).toBe("Human sentinel");
		});
	}, 60_000);

	it("opens a default tab in the browser of the tab omp used last, not the first selected one", async () => {
		const secondHello = Promise.withResolvers<void>();
		let hellos = 0;
		await withRelay(
			async ({ fixture, open }) => {
				// The first browser shows the first selected tab, which a new tab would otherwise follow.
				const human = await fixture.browser.newPage();
				await human.goto(`${fixture.origin}/human`);
				await human.bringToFront();
				/** The browser a relay target id belongs to (`PAGE<browser>.<tab>`). */
				const browserOf = ({ tab }: { tab: { targetId: string } }) =>
					tab.targetId.slice(4, tab.targetId.lastIndexOf("."));
				// Borrowing waits until the relay lists the tab, so the first browser's selected tab is listed first.
				const inFirst = await open("near-human", { target: "Human sentinel" });
				const other = await fixture.launchBrowser();
				// The relay announces a browser's tabs to connected clients only as they change after its hello.
				await secondHello.promise;
				await (await other.browser.newPage()).goto(`${fixture.origin}/first`);
				const inSecond = await open("near-other", { target: "First" });
				expect(browserOf(inSecond)).not.toBe(browserOf(inFirst));
				expect(browserOf(await open("near-own", { url: "/second" }))).toBe(browserOf(inSecond));
			},
			message => {
				if (message === "extension connected" && ++hellos === 2) secondHello.resolve();
			},
		);
	}, 60_000);

	it("opens a default tab in the last-used browser after discovery starts while its extension is offline", async () => {
		const adopted = new Set<string>();
		const secondBrowser = Promise.withResolvers<void>();
		let firstInstance: string | undefined;
		const fixture = await launchRelayFixture((message, data) => {
			if (message !== "extension connected" || typeof data?.instanceId !== "string") return;
			adopted.add(data.instanceId);
			firstInstance ??= data.instanceId;
			if (data.instanceId !== firstInstance) secondBrowser.resolve();
		});
		const names = [
			`relay-forced-near-human-${process.pid}`,
			`relay-forced-near-other-${process.pid}`,
			`relay-forced-near-own-${process.pid}`,
		];
		const browserOf = (targetId: string) => targetId.slice(4, targetId.lastIndexOf("."));
		const abort = new AbortController();
		let relay: BrowserHandle | undefined;
		let acquiring: Promise<BrowserHandle> | undefined;
		let gate: { restore(): void } | undefined;
		let helloHeld = false;
		let helloReleased = false;
		let fixtureClosed = false;
		const acquisitionFailed = Promise.withResolvers<never>();
		void acquisitionFailed.promise.catch(() => undefined);
		try {
			const human = await fixture.browser.newPage();
			await human.goto(`${fixture.origin}/human`);
			await human.bringToFront();
			await workerOp(fixture, { op: "synced" });
			expect(fixture.server.bridge.listTargets()).toContainEqual(
				expect.objectContaining({ url: `${fixture.origin}/human` }),
			);
			expect(firstInstance).toBeDefined();
			expect(adopted.size).toBe(1);
			await workerOp(fixture, { op: "arm", gate: "hello", repeat: true });
			const controller = holdOfflineDiscovery(fixture);
			gate = controller;
			acquiring = acquireBrowser(
				{ kind: "relay", cdpUrl: fixture.cdpUrl },
				{ cwd: process.cwd(), signal: abort.signal },
			);
			void acquiring.catch(error => acquisitionFailed.reject(error));
			await Promise.race([controller.discovery, acquisitionFailed.promise]);
			const nativeClose = await Promise.race([fixture.closeLink(), acquisitionFailed.promise]);
			expect(nativeClose).toMatchObject({ closed: true, sequence: expect.any(Number) });
			await Promise.race([controller.offline, acquisitionFailed.promise]);
			expect(fixture.server.bridge.ready).toBeFalse();
			await Promise.race([workerOp(fixture, { op: "connectAgain" }), acquisitionFailed.promise]);
			await Promise.race([workerOp(fixture, { op: "held", gate: "hello" }), acquisitionFailed.promise]);
			helloHeld = true;
			await controller.forwardOffline();
			await Promise.race([controller.configured, acquisitionFailed.promise]);
			controller.assertConfigured();
			relay = await acquiring;
			expect(fixture.server.bridge.ready).toBeFalse();
			await workerOp(fixture, { op: "release", gate: "hello" });
			helloReleased = true;
			expect(fixture.server.bridge.ready).toBeTrue();
			let inFirst: AcquireTabResult;
			try {
				inFirst = await acquireTab(names[0]!, relay, { target: "Human sentinel", timeoutMs: 15_000 });
			} catch (error) {
				throw new Error(`first borrow (acquireTab #1): ${error instanceof Error ? error.message : String(error)}`, {
					cause: error,
				});
			}
			const other = await fixture.launchBrowser();
			await secondBrowser.promise;
			await (await other.browser.newPage()).goto(`${fixture.origin}/first`);
			let inSecond: AcquireTabResult;
			try {
				inSecond = await acquireTab(names[1]!, relay, { target: "First", timeoutMs: 15_000 });
			} catch (error) {
				throw new Error(
					`second borrow (acquireTab #2): ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			}
			expect(browserOf(inSecond.tab.targetId)).not.toBe(browserOf(inFirst.tab.targetId));
			let owned: AcquireTabResult;
			try {
				owned = await acquireTab(names[2]!, relay, { url: `${fixture.origin}/second`, timeoutMs: 15_000 });
			} catch (error) {
				throw new Error(`owned create (acquireTab #3): ${error instanceof Error ? error.message : String(error)}`, {
					cause: error,
				});
			}
			expect(browserOf(owned.tab.targetId)).toBe(browserOf(inSecond.tab.targetId));
		} finally {
			abort.abort();
			try {
				gate?.restore();
				// Passing the held step never waits for a pong from an offline browser.
				if (helloHeld && !helloReleased)
					await workerOp(fixture, { op: "pass", gate: "hello" }).catch(() => undefined);
			} finally {
				try {
					if (!relay && acquiring) {
						try {
							await fixture.close();
						} finally {
							fixtureClosed = true;
							relay = await acquiring.catch(() => undefined);
						}
					}
					for (const name of names) await releaseTab(name).catch(() => undefined);
					if (relay) await releaseBrowser(relay, { kill: false });
				} finally {
					if (!fixtureClosed) await fixture.close();
				}
			}
		}
	}, 60_000);

	it("closes an owned tab Chrome refuses to close at first", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const { tab, name } = await open("refused-close", { url: "/first" });
			// A release sends two closes (the worker's, then the supervisor's by id); Chrome refuses the first two tries.
			await fixture.inExtension('chrome.runtime.sendMessage({ op: "refuseRemoves", count: 2 })');
			await releaseTab(name);
			// The close returned with the tab gone.
			expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
		});
	}, 60_000);

	it("leaves a persist tab open in the user's browser when its session ends and closes the others", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const owner = `relay-session-${process.pid}`;
			const kept = await open("persist", { url: "/first", ownerSessionId: owner, persist: true });
			const closed = await open("plain", { url: "/second", ownerSessionId: owner });
			// What session dispose runs.
			expect(await releaseTabsForOwner(owner, { kill: true })).toBe(2);
			const keptTabId = chromeTabId(kept.tab.targetId);
			expect(await fixture.inExtension(`chrome.tabs.get(${keptTabId}).then(tab => tab.url)`)).toBe(
				`${fixture.origin}/first`,
			);
			expect(await chromeTab(chromeTabId(closed.tab.targetId))).toBeNull();
			expect(getTabsMapForTest().has(kept.name)).toBeFalse();
		});
	}, 60_000);

	it("closes a persist tab whose close joins its session's end", async () => {
		await withRelay(async ({ open, chromeTab }) => {
			const owner = `relay-joined-session-${process.pid}`;
			const { tab, name } = await open("joined-close", { url: "/first", ownerSessionId: owner, persist: true });
			const ending = releaseTabsForOwner(owner, { kill: true });
			expect(await releaseTab(name)).toBe(true);
			await ending;
			expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
		});
	}, 60_000);

	it("closes a persist tab when its close joins after the keep decision and browser disconnect", async () => {
		await withRelay(async ({ connect, open, chromeTab }) => {
			const relay = await connect();
			if (!("browser" in relay)) throw new Error("Expected relay Chromium");
			const owner = `relay-late-session-${process.pid}`;
			const { tab, name } = await open("late-close", { url: "/first", ownerSessionId: owner, persist: true });
			const disconnect = relay.browser.disconnect.bind(relay.browser);
			let closing: Promise<boolean> | undefined;
			// releaseBrowser disconnects only after the supervisor has decided to keep the page.
			relay.browser.disconnect = () => {
				const disconnected = disconnect();
				closing = releaseTab(name);
				return disconnected;
			};
			try {
				await releaseTabsForOwner(owner, { kill: true });
				expect(closing).toBeDefined();
				expect(await closing).toBe(true);
				expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
			} finally {
				relay.browser.disconnect = disconnect;
			}
		});
	}, 60_000);

	it("empties a password manager's menu only in the tab omp drives", async () => {
		// A stand-in password manager: a focused password field opens its inline menu, a chrome-extension:// frame in
		// a closed shadow root, the way 1Password draws it.
		const { vaultDir, vaultId } = await writeStandInVault(
			`document.addEventListener("focusin", event => {
	if (event.target.type !== "password" || document.querySelector("vault-menu")) return;
	const host = document.createElement("vault-menu");
	const menu = document.createElement("iframe");
	menu.src = chrome.runtime.getURL("menu.html");
	host.attachShadow({ mode: "closed" }).append(menu);
	document.body.append(host);
});`,
		);
		await withRelay(
			async ({ fixture, open }) => {
				const menuOpen = (page: Page) => page.frames().some(frame => frame.url().startsWith("chrome-extension://"));
				const driven = await fixture.browser.newPage();
				await driven.goto(`${fixture.origin}/login?who=driven`);
				// The user's own tab has its menu open when omp connects.
				const user = await fixture.browser.newPage();
				await user.goto(`${fixture.origin}/login?who=user`);
				await user.focus("#pw");
				await user.waitForFrame(frame => frame.url().startsWith("chrome-extension://"));
				const { name } = await open("vault", { target: "Login driven", timeoutMs: 20_000 });
				const fill = "await tab.fill('#pw', 'secret'); return await tab.value('#pw');";
				// Focusing the field opens the menu, and Chrome detaches omp from the tab during the call.
				const failed = await run(name, fill).then(shown, (error: unknown) => String(error));
				const filled = await run(name, fill);
				expect(filled.returnValue).toBe("secret");
				// A call names what omp hid, once: that call, the next or a later one, as the relay reports it. Chrome can
				// also drop omp as the menu starts loading and that load then never commit: omp hid nothing, and says nothing.
				if ((await emptiedFrames(driven)) > 0) {
					const told = await untilNamed(name, vaultId, failed, shown(filled));
					expect(occurrences(told.join("\n"), vaultId)).toBe(1);
					expect(told.join("\n")).toContain(`"menu.html"`);
					expect(told.at(-1)).not.toContain(vaultId);
				} else {
					expect(`${failed}\n${shown(filled)}\n${shown(await run(name, fill))}`).not.toContain(vaultId);
				}
				// The menu opened, and its frame was emptied.
				expect(await driven.$("vault-menu")).not.toBeNull();
				expect(menuOpen(driven)).toBeFalse();
				// Chrome refused the relay the user's tab too, yet its menu there is left alone.
				expect(menuOpen(user)).toBeTrue();
			},
			undefined,
			[vaultDir],
		);
	}, 60_000);

	it("says once what it hid when a submit opens a password manager's save card", async () => {
		const { vaultDir, vaultId } = await writeStandInVault(
			`document.addEventListener("submit", () => {
	const card = document.createElement("vault-notification");
	const frame = document.createElement("iframe");
	frame.src = chrome.runtime.getURL("notification.html");
	card.attachShadow({ mode: "closed" }).append(frame);
	document.documentElement.append(card);
}, true);`,
		);
		await withRelay(
			async ({ fixture, open }) => {
				const { name } = await open("vault-submit", { url: "/login?who=submit", timeoutMs: 20_000 });
				const page = (await fixture.browser.pages()).find(page => page.url().includes("who=submit"));
				if (!page) throw new Error("omp's tab is gone");
				// The page adds frames of its own as the card opens, so one sweep empties them with it: one to an extension
				// that is not installed, one to a vault page no site may load, and one whose `src` carries page text.
				await page.evaluate(`document.addEventListener("submit", () => {
	for (const src of ["chrome-extension://${"p".repeat(32)}/decoy.html", "chrome-extension://${vaultId}/private.html", "chrome-extension://${vaultId}/Page text/../notification.html"]) {
		const frame = document.createElement("iframe");
		frame.src = src;
		document.body.append(frame);
	}
});`);
				const submitted = await run(name, "await tab.click('#go');").then(shown, (error: unknown) => String(error));
				const firstRead = await run(name, "return await tab.title();").then(
					result => {
						expect(result.returnValue).toBe("Signed in");
						return shown(result);
					},
					(error: unknown) => {
						if (!(error instanceof Error) || !error.message.includes("omp could not reattach to the tab"))
							throw error;
						return error.message;
					},
				);
				// A blocked decoy can finish on Chrome's internal error document, which still refuses debugging.
				// Check the submitted document from the fixture before navigating away, not by retrying a refused read.
				// Poll: puppeteer's waitForFrame re-checks only on a frame attach or navigation, and the last frame to
				// settle may bring neither.
				const frameUrls = () =>
					page
						.mainFrame()
						.childFrames()
						.map(frame => frame.url());
				const settledBy = Date.now() + 10_000;
				while (
					!(
						frameUrls().length === 4 &&
						frameUrls().every(url => url === "about:srcdoc" || url === "chrome-error://chromewebdata/")
					)
				) {
					if (Date.now() > settledBy)
						throw new Error(`the page's frames never settled: ${JSON.stringify(frameUrls())}`);
					await Bun.sleep(50);
				}
				expect(await page.title()).toBe("Signed in");
				expect(page.frames().filter(frame => frame.url().startsWith("chrome-extension://"))).toEqual([]);
				await page.goto(`${fixture.origin}/second`);
				const nextPage = await run(name, "return await tab.title();");
				expect(nextPage.returnValue).toBe("Second");
				const notices = await untilNamed(name, vaultId, submitted, firstRead, shown(nextPage));
				const transcript = notices.join("\n");
				// The card's page, once, by the title the vault gave it.
				expect(occurrences(transcript, vaultId)).toBe(1);
				expect(transcript).toContain(`"notification.html"`);
				expect(transcript).toContain(`"Vault: save login"`);
				expect(notices.at(-1)).not.toContain(vaultId);
				// The page's frames to an extension that is not installed, or to a page the vault does not expose, are emptied
				// but never reported: they could not have shown that extension's page. A `/../` in a planted `src` still
				// loads the vault's page; only the URL that loaded is reported.
				for (const hidden of ["decoy.html", "private.html", "Page text"]) expect(transcript).not.toContain(hidden);
			},
			undefined,
			[vaultDir],
		);
	}, 60_000);

	it("closes an owned relay tab whose debugger the user dismissed", async () => {
		const detached = Promise.withResolvers<void>();
		let ownedTabId = 0;
		await withRelay(
			async ({ fixture, open, chromeTab }) => {
				const human = await fixture.browser.newPage();
				await human.goto(`${fixture.origin}/human`);
				const other = await open("detached-other", { url: "/second", timeoutMs: 20_000 });
				const { tab, name } = await open("detached", { url: "/first", timeoutMs: 20_000 });
				ownedTabId = chromeTabId(tab.targetId);
				const listed = () => fixture.server.bridge.listTargets().some(target => target.id === tab.targetId);
				expect(listed()).toBeTrue();
				// Replay the infobar dismissal through the extension's real listener.
				expect(
					await fixture.inExtension(`chrome.runtime.sendMessage({ op: "dismissDebugger", tabId: ${ownedTabId} })`),
				).toEqual({});
				await detached.promise;
				expect(listed()).toBeFalse();
				expect(await chromeTab(ownedTabId)).not.toBeNull();
				await releaseTab(name);
				expect(await chromeTab(ownedTabId)).toBeNull();
				expect(await chromeTab(chromeTabId(other.tab.targetId))).not.toBeNull();
				expect(await human.title()).toBe("Human sentinel");
			},
			(message, data) => {
				if (
					message === "tab detached" &&
					typeof data?.tabKey === "string" &&
					data.tabKey.endsWith(`:${ownedTabId}`)
				)
					detached.resolve();
			},
		);
	}, 60_000);

	it("keeps a file in Chrome's own folder that has the name a wait gives its download, unless the wait means that folder", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name } = await open("download", { url: "/download" });
			const own = path.join(fixture.downloads, "march.csv");
			await Bun.write(own, "the user's own");
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-wanted-"));
			tempDirs.push(dir);
			const download = async (options: object) =>
				(
					await run(
						name,
						`const pending = tab.waitForDownload(${JSON.stringify({ timeout: 10000, ...options })}); await tab.click('#report'); return await pending;`,
						20_000,
					)
				).returnValue as BrowserDownload;

			expect((await download({ dir, filename: "march.csv" })).path).toBe(path.join(dir, "march.csv"));
			expect(await Bun.file(path.join(dir, "march.csv")).text()).toBe("a,b\n1,2\n");
			expect(await Bun.file(own).text()).toBe("the user's own");

			expect((await download({ filename: "march.csv" })).path).toBe(own);
			expect(await Bun.file(own).text()).toBe("a,b\n1,2\n");
			expect(await fs.readdir(fixture.downloads)).toEqual(["march.csv"]);
		});
	}, 60_000);

	it("reports a relay tab's downloads at the path Chrome saved them to, each its own file even when a later one finishes first", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name } = await open("download", { url: "/download" });
			const waitForDownload = async () =>
				(await run(name, "return await tab.waitForDownload({ timeout: 10000 });", 20_000))
					.returnValue as BrowserDownload;
			// Clicked before any wait: the tab tracks downloads from the moment it opens. The download finishes before
			// the wait starts, the way it does on a fast machine.
			await run(name, "await tab.click('#report');", 20_000);
			const finishedBy = Date.now() + 10_000;
			while (((await run(name, "return (await tab.downloads()).length;")).returnValue as number) === 0) {
				if (Date.now() > finishedBy) throw new Error("the download did not finish");
				await Bun.sleep(20);
			}
			const download = await waitForDownload();
			expect(download).toEqual({
				path: path.join(fixture.downloads, "report.csv"),
				suggestedFilename: "report.csv",
				filename: "report.csv",
				url: `${fixture.origin}/report.csv`,
				finalUrl: `${fixture.origin}/report.csv`,
				mimeType: "text/csv",
				bytes: 8,
				state: "complete",
			});
			expect(await Bun.file(download.path).text()).toBe("a,b\n1,2\n");
			// The wait let the site start several downloads without Chrome's prompt.
			expect(
				await fixture.inExtension(
					`chrome.contentSettings.automaticDownloads.get({ primaryUrl: ${JSON.stringify(`${fixture.origin}/`)} }).then(found => found.setting)`,
				),
			).toBe("allow");

			// From a cross-site frame.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/framed`)}); await (await tab.frame('iframe')).click('#report');`,
				20_000,
			);
			const framed = await waitForDownload();
			expect(framed.url).toBe(`http://localhost:${new URL(fixture.origin).port}/report.csv`);
			expect(framed.path).toBe(path.join(fixture.downloads, "report (1).csv"));
			expect((await run(name, "return await tab.downloads();")).returnValue).toEqual([download, framed]);

			// Two downloads of one URL: Chrome names the first `held.csv` and the second `held (1).csv`; the second
			// finishes first.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/download`)}); await tab.click('#held');`,
				20_000,
			);
			const first = await fixture.heldDownload(0);
			await run(name, "await tab.click('#held');", 20_000);
			const second = await fixture.heldDownload(1);
			second.resolve();
			expect((await waitForDownload()).path).toBe(path.join(fixture.downloads, "held (1).csv"));
			first.resolve();
			const earlier = await waitForDownload();
			expect(earlier.path).toBe(path.join(fixture.downloads, "held.csv"));
			expect(await Bun.file(earlier.path).text()).toBe("a,b\n1,2\n");

			// From a tab the link opened, which Chrome turns into the download and closes: no page of omp's reports it.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/download`)}); await tab.click('#popup');`,
				20_000,
			);
			const popped = await waitForDownload();
			expect(popped).toMatchObject({ url: `${fixture.origin}/report.csv`, state: "complete" });
			expect(await Bun.file(popped.path).text()).toBe("a,b\n1,2\n");

			// A wait names the file Chrome saves, and moves it to the caller's folder.
			const wanted = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-wanted-"));
			tempDirs.push(wanted);
			const placed = (
				await run(
					name,
					`const pending = tab.waitForDownload({ dir: ${JSON.stringify(wanted)}, filename: "march.csv", timeout: 10000 }); await tab.click('#report'); return await pending;`,
					20_000,
				)
			).returnValue as BrowserDownload;
			expect(placed).toMatchObject({
				path: path.join(wanted, "march.csv"),
				filename: "march.csv",
				state: "complete",
			});
			expect(await Bun.file(placed.path).text()).toBe("a,b\n1,2\n");
		});
	}, 60_000);

	it("saves a PDF a link opens in the tab as the tab's download", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name, tab } = await open("pdf", { url: "/download" });
			const pdfUrl = `${fixture.origin}/statement.pdf`;
			// Chrome detaches omp as the tab opens its PDF viewer, which may fail this call.
			const clicked = await run(name, "await tab.click('#pdf');", 20_000).then(shown, (error: unknown) =>
				String(error),
			);
			expect(clicked).toContain(pdfUrl);
			// The call can end on the PDF's response, before the viewer commits; leaving then would cancel it, and the
			// tab would never have shown the PDF.
			await fixture.inExtension(`(() => {
	const { promise, resolve } = Promise.withResolvers();
	const tabId = ${chromeTabId(tab.targetId)};
	const settle = tab => {
		if (tab.url !== ${JSON.stringify(pdfUrl)}) return;
		chrome.tabs.onUpdated.removeListener(updated);
		resolve(true);
	};
	const updated = (id, _change, tab) => id === tabId && settle(tab);
	chrome.tabs.onUpdated.addListener(updated);
	chrome.tabs.get(tabId).then(settle);
	return promise;
})()`);
			await run(name, `await tab.goto(${JSON.stringify(`${fixture.origin}/download`)});`, 20_000);
			const result = await run(name, "return await tab.waitForDownload({ timeout: 10000 });", 20_000);
			const saved = result.returnValue as BrowserDownload;
			expect(saved).toMatchObject({ mimeType: "application/pdf", state: "complete" });
			expect(await Bun.file(saved.path).text()).toBe(PDF);
		});
	}, 60_000);

	it("saves a file the page fetches with the user's session", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name } = await open("fetch-file", { url: "/download" });
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-fetch-"));
			tempDirs.push(dir);
			const fetched = (
				await run(name, `return await tab.fetchFile("/report.csv", { dir: ${JSON.stringify(dir)} });`, 20_000)
			).returnValue as BrowserDownload;
			expect(fetched).toEqual({
				path: path.join(dir, "report.csv"),
				suggestedFilename: "report.csv",
				filename: "report.csv",
				url: "/report.csv",
				finalUrl: `${fixture.origin}/report.csv`,
				mimeType: "text/csv",
				bytes: 8,
				state: "complete",
			});
			expect(await Bun.file(fetched.path).text()).toBe("a,b\n1,2\n");
			expect((await run(name, "return await tab.downloads();")).returnValue).toEqual([fetched]);
		});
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
		tempDirs.push(downloadDir);
		const blockedDownloadPath = path.join(downloadDir, "not-a-directory");
		await Bun.write(blockedDownloadPath, "existing file");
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
			const cdp = await launched.browser.target().createCDPSession();
			const { targetInfos } = await cdp.send("Target.getTargets");
			await cdp.detach();
			expect(targetInfos.map(info => info.targetId)).not.toContain(target._targetId);
		} finally {
			await retried?.close();
			await failed.close();
			await page.close().catch(() => undefined);
			await releaseBrowser(launched, { kill: true });
		}
	}, 30_000);

	it("fails at once for a target that is gone from a relay, which answers an unknown id with its own target", async () => {
		const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in launched)) throw new Error("Expected Chromium");
		// The omp relay answers `Target.getTargetInfo` for an id it does not have with its own browser target.
		const send = Connection.prototype.send;
		const relayLike = spyOn(Connection.prototype, "send").mockImplementation(function (
			this: Connection,
			...args: Parameters<Connection["send"]>
		) {
			const [method, params] = args;
			if (method === "Target.getTargetInfo" && (params as { targetId?: string } | undefined)?.targetId === "gone")
				return Promise.resolve({ targetInfo: { targetId: "relay-browser", type: "browser" } }) as never;
			return send.apply(this, args);
		});
		const waits = spyOn(Browser.prototype, "waitForTarget");
		const worker = startWorker({
			mode: "attach",
			browserWSEndpoint: launched.wsEndpoint,
			safeDir: getPuppeteerDir(),
			uploadDir: "/tmp/omp-uploads-test",
			page: { kind: "borrowed", targetId: "gone" },
		});
		try {
			const outcome = await worker.outcome;
			if (outcome.type !== "init-failed") throw new Error("Expected the attach to fail");
			expect(outcome.error.message).toContain("Target gone is no longer available on the attached browser");
			// No wait for a target the browser does not have.
			expect(waits).not.toHaveBeenCalled();
		} finally {
			relayLike.mockRestore();
			waits.mockRestore();
			await worker.close();
			await releaseBrowser(launched, { kill: true });
		}
	}, 30_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("relay extension redial", () => {
	/**
	 * The relay drops the extension's link, as a lost connection would; the native host links again and the worker
	 * says hello on the new link. `step` names the row's step in a failure.
	 */
	const redial = (fixture: RelayFixture, step: string) =>
		fixture.closeLink().catch(error => {
			throw new Error(`redial for ${step}: ${error instanceof Error ? error.message : String(error)}`, {
				cause: error,
			});
		});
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
			targetInfo?: { targetId: string; type?: string };
			args?: Array<{ value?: unknown }>;
		};
		result?: { sessionId?: string; targetId?: string };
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
			// The extension runs a tab's attaches one at a time, as Chrome answers them: the new link's attach waits for
			// the held one, so Chrome answers that first.
			await workerOp(fixture, { op: "pass", gate: "attach" });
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

	// B1 — Source-derived predictions, not runs. At the before-control (these assertions with C1 code), the first
	// assertion to fail is the sessionless same-socket check: the relay keeps no removed ids, so the late report
	// recreates the tab its socket removed (bridge.ts:1806-1808 at 30f6bae0). The sessionless restart and reused-create
	// guards run before it and pass there; they prove no fix. Injected schedule: the sessionless peer's frames go over
	// in-process sockets, and Chrome sent none of them. The real browser's case follows unchanged: its activation is
	// newer than the snapshot, so background.ts:458-461 sends its stale answer after the removal, and
	// bridge.ts:1806-1808 recreates the closed tab. Forced schedule: `hello` holds the built hello and `tabsGet` holds
	// the activation answer. Predicted at the fix head: a sessionless peer's removals hold within its socket only, a
	// removed tab's delayed reports are dropped, and every assertion passes.
	it("does not list a closed tab again when an activation after the snapshot answers late", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			const bridge = fixture.server.bridge;
			const peerUrl = (path: string) => `https://sessionless.example/${path}`;
			const peerTab = (tabId: number, path: string): TabSnapshot => ({
				tabId,
				url: peerUrl(path),
				title: path,
				active: false,
				discarded: false,
				windowId: 1,
				pinned: false,
				groupId: -1,
			});
			const peerTargets = () => bridge.listTargets().filter(target => target.url.startsWith(peerUrl("")));
			/** Connects a socket of a peer whose hello names no browser run, as an extension older than run ids does. */
			function connectPeer(tabs: TabSnapshot[]) {
				const rpcs: Array<{ id: number; op: string }> = [];
				const socket = {
					send(text: string) {
						const message = JSON.parse(text) as { t: string; id: number; op: string };
						if (message.t === "rpc") rpcs.push(message);
					},
					close() {},
				};
				const send = (message: Record<string, unknown>) => bridge.extMessage(socket, JSON.stringify(message));
				bridge.extConnected(socket);
				send({
					t: "hello",
					instanceId: "sessionless-peer",
					userAgent: "test",
					browserVersion: "Chrome/151.0.0.0",
					discardedTabsProtocol: 1,
					tabs,
					attachedTabIds: [],
				});
				return { rpcs, send, close: () => bridge.extClosed(socket) };
			}
			// Retained guard: by its next socket, the peer's browser may have restarted and given a new tab the old id.
			const firstRun = connectPeer([peerTab(5, "old")]);
			firstRun.send({ t: "tabRemoved", tabId: 5 });
			firstRun.close();
			const secondRun = connectPeer([peerTab(5, "new")]);
			secondRun.send({ t: "tabUpdated", tab: peerTab(5, "navigated") });
			const navigated = peerTargets().map(target => [chromeTabId(target.id), target.url]);
			expect(navigated).toEqual([[5, peerUrl("navigated")]]);
			secondRun.send({ t: "tabRemoved", tabId: 5 });
			secondRun.close();
			// Retained guard: a tab omp opens after a later socket's hello may reuse that id too.
			const thirdRun = connectPeer([peerTab(8, "near")]);
			const near = peerTargets()[0]?.id;
			if (!near) throw new Error("The relay lists no tab of the sessionless peer");
			const creating = client.call("Target.createTarget", { url: peerUrl("created"), nearTargetId: near });
			const create = thirdRun.rpcs.find(rpc => rpc.op === "createTab");
			if (!create) throw new Error("The relay asked the sessionless peer to open no tab");
			thirdRun.send({ t: "rpcResult", id: create.id, ok: true, result: { tab: peerTab(5, "created") } });
			const created = `${near.slice(0, near.lastIndexOf("."))}.5`;
			expect((await creating).result?.targetId).toBe(created);
			expect(peerTargets().map(target => target.id)).toContain(created);
			// Within one socket, a late report about a tab that socket removed is dropped, as for a peer naming its run.
			thirdRun.send({ t: "tabRemoved", tabId: 5 });
			thirdRun.send({ t: "tabUpdated", tab: peerTab(5, "created") });
			expect(peerTargets().map(target => target.id)).not.toContain(created);
			thirdRun.close();

			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/first`);
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await workerOp(fixture, { op: "arm", gate: "tabsGet" });
			await redial(fixture, "activation-after-snapshot-close");
			await workerOp(fixture, { op: "held", gate: "hello" });
			await fixture.inExtension(`chrome.tabs.update(${tabId}, { active: true }).then(() => undefined)`);
			await workerOp(fixture, { op: "held", gate: "tabsGet" });
			await page.close();
			await workerOp(fixture, { op: "sent", text: JSON.stringify({ t: "tabRemoved", tabId }) });
			await workerOp(fixture, { op: "pass", gate: "tabsGet" });
			await workerOp(fixture, { op: "release", gate: "hello" });
			expect(fixture.server.bridge.listTargets().map(target => chromeTabId(target.id))).not.toContain(tabId);
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);

	// B2 — Source-derived prediction, not a run: at 30f6bae0 the newer-URL/title assertion fails. On a live socket,
	// background.ts:458-461 checks only the hello's age, not the navigation; bridge.ts:1817 applies the older answer.
	// Forced schedule: `tabsGet` holds the activation answer until the navigation update is sent.
	// Predicted at the fix head: the newer tab update invalidates the answer and the assertion passes.
	it("keeps a navigation newer than a live socket's delayed activation answer", async () => {
		const fixture = await launchRelayFixture();
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/first`);
			await workerOp(fixture, { op: "arm", gate: "tabsGet" });
			await fixture.inExtension(`chrome.tabs.update(${tabId}, { active: true }).then(() => undefined)`);
			await workerOp(fixture, { op: "held", gate: "tabsGet" });
			const newer = `${fixture.origin}/login?who=live`;
			await page.goto(newer);
			await workerOp(fixture, {
				op: "sent",
				text: `{"t":"tabUpdated","tab":{"tabId":${tabId},"url":"${newer}","title":"Login live"`,
			});
			await workerOp(fixture, { op: "release", gate: "tabsGet" });
			const listed = fixture.server.bridge.listTargets().find(target => chromeTabId(target.id) === tabId);
			expect(listed).toMatchObject({ url: newer, title: "Login live" });
		} finally {
			await fixture.close();
		}
	}, 60_000);

	// B3 — Source-derived prediction, not a run: at 30f6bae0 the first tab's inactive assertion fails.
	// background.ts:458-461 sends its delayed activation report after the other tab's report; bridge.ts:1805,1824-1829
	// marks the older activation active again. Forced schedule: `tabsGet` holds the first answer, not the second.
	// Predicted at the fix head: the newest activation in the activation event's windowId wins and both flags pass.
	it("keeps the newest active tab in a window when an earlier activation answers last", async () => {
		const fixture = await launchRelayFixture();
		try {
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/second`);
			const firstId = (await secondTabId(fixture)) as number;
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/first`);
			const lastId = (await fixture.inExtension(
				'chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url.endsWith("/first")).id)',
			)) as number;
			await workerOp(fixture, { op: "arm", gate: "tabsGet" });
			await fixture.inExtension(`chrome.tabs.update(${firstId}, { active: true }).then(() => undefined)`);
			await workerOp(fixture, { op: "held", gate: "tabsGet" });
			await fixture.inExtension(`chrome.tabs.update(${lastId}, { active: true }).then(() => undefined)`);
			await workerOp(fixture, {
				op: "sent",
				text: `{"t":"tabUpdated","tab":{"tabId":${lastId},"url":"${fixture.origin}/first","title":"First","active":true`,
			});
			await workerOp(fixture, { op: "release", gate: "tabsGet" });
			// Chrome's flags also establish that these activations were in the same window.
			expect(await chromeTab(fixture, firstId)).toEqual({ active: false });
			expect(await chromeTab(fixture, lastId)).toEqual({ active: true });
			const listed = fixture.server.bridge.listTargets();
			expect(listed.find(target => chromeTabId(target.id) === firstId)).toMatchObject({ active: "false" });
			expect(listed.find(target => chromeTabId(target.id) === lastId)).toMatchObject({ active: "true" });
		} finally {
			await fixture.close();
		}
	}, 60_000);

	// B4 — Source-derived prediction, not a run: at 30f6bae0 the error-reply assertion fails. background.ts:306-311
	// returns the held creation snapshot after removal; bridge.ts:1562 recreates the tab and :1581 replies with its
	// dead target id. Forced schedule: `tabsCreate` holds Chrome's successful create answer until removal is applied.
	// Predicted at the fix head: the released answer gets an error reply before the sync ping, without a listed/dead id.
	it("answers createTarget with an error when its tab closes before Chrome's create answer arrives", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			await workerOp(fixture, { op: "arm", gate: "tabsCreate" });
			const creating = client.call("Target.createTarget", { url: `${fixture.origin}/second`, background: true });
			await workerOp(fixture, { op: "held", gate: "tabsCreate" });
			await workerOp(fixture, {
				op: "sent",
				text: `"url":"${fixture.origin}/second","title":"Second"`,
			});
			const tabId = (await secondTabId(fixture)) as number;
			await workerOp(fixture, { op: "sent", text: `{"t":"tabCreated","tab":{"tabId":${tabId},` });
			await fixture.inExtension(`chrome.tabs.remove(${tabId})`);
			await workerOp(fixture, { op: "sent", text: JSON.stringify({ t: "tabRemoved", tabId }) });
			await workerOp(fixture, { op: "synced" });
			await workerOp(fixture, { op: "release", gate: "tabsCreate" });
			// The ping barrier must see the reply, not leave this caller waiting for the RPC's 20 s timeout.
			const reply = client.messages.find(message => message.id !== undefined);
			expect(reply).toBeDefined();
			expect(reply?.error?.message).toBeDefined();
			expect(reply?.result?.targetId).toBeUndefined();
			expect(fixture.server.bridge.listTargets().map(target => chromeTabId(target.id))).not.toContain(tabId);
			await creating;
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);

	// B5 — Source-derived prediction, not a run: at 30f6bae0 the log-before-child-retirement assertion fails.
	// bridge.ts:828 forgets the child before :861 replays its log, which :1683 then drops. Forced schedule: `snapshot`
	// and `hello` hold the new hello; `dismissDebugger` really detaches, then injects `target_closed` into the listener.
	// This stands in for a Chrome-originated detach, which this harness has not observed.
	// Retained guard first: `hello` holds an older attachedTabIds probe, then the injected non-user detach must win.
	// Source-derived prediction: that guard passes at 30f6bae0 (:824 precedes :861). At the fix head both it and
	// delivery pass: the later client attach reaches Chrome again and its first command succeeds.
	it("delivers a frame event before retiring its child session when the parent detaches before the snapshot", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/framed`);
			const tabId = (await fixture.inExtension(
				'chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url.endsWith("/framed")).id)',
			)) as number;
			await attachPage(fixture, client, tabId);
			// A detach sent after the probe must not be overwritten by that probe's attachedTabIds.
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "detach-after-probe");
			await workerOp(fixture, { op: "held", gate: "hello" });
			expect(await workerOp(fixture, { op: "dismissDebugger", tabId, reason: "target_closed" })).toEqual({});
			await workerOp(fixture, { op: "release", gate: "hello" });
			const pageSession = await attachPage(fixture, client, tabId);
			const firstCommand = await client.call("Runtime.evaluate", { expression: "document.title" }, pageSession);
			expect(firstCommand.error).toBeUndefined();
			expect(firstCommand).toMatchObject({ result: { result: { value: "Framed" } } });
			const autoAttach = await client.call(
				"Target.setAutoAttach",
				{ autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
				pageSession,
			);
			expect(autoAttach.error).toBeUndefined();
			await workerOp(fixture, { op: "synced" });
			const childSession = client.messages.find(
				message =>
					message.sessionId === pageSession &&
					message.method === "Target.attachedToTarget" &&
					message.params?.targetInfo?.type === "iframe",
			)?.params?.sessionId;
			if (!childSession) throw new Error("The relay did not announce the out-of-process frame");
			expect((await client.call("Runtime.enable", {}, childSession)).error).toBeUndefined();
			await workerOp(fixture, { op: "arm", gate: "snapshot" });
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "frame-detached-before-probe");
			await workerOp(fixture, { op: "held", gate: "snapshot" });
			const frame = page.frames().find(frame => frame.url().startsWith("http://localhost:"));
			if (!frame) throw new Error("The framed page has no cross-site frame");
			const line = "frame logged before the parent detached";
			await frame.evaluate(text => console.log(text), line);
			await workerOp(fixture, { op: "sent", text: line });
			expect(await workerOp(fixture, { op: "dismissDebugger", tabId, reason: "target_closed" })).toEqual({});
			await workerOp(fixture, { op: "pass", gate: "snapshot" });
			await workerOp(fixture, { op: "held", gate: "hello" });
			await workerOp(fixture, { op: "release", gate: "hello" });
			const seen = client.messages.flatMap(message => {
				if (message.sessionId === childSession && message.method === "Runtime.consoleAPICalled") {
					return message.params?.args?.[0]?.value === line ? ["log"] : [];
				}
				if (message.method === "Target.detachedFromTarget" && message.params?.sessionId === childSession) {
					return ["child retired"];
				}
				return [];
			});
			expect(seen).toEqual(["log", "child retired"]);
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);

	// B6 — Source-derived prediction, not a run: at C1's predecessor (relay code as at 30f6bae0) the
	// log-before-session-retirement assertion fails. bridge.ts:829-834 retracts the discarded tab before :861 replays
	// the log; :1707-1720 has no page session left. Injected hello, not a Chrome discard: on chrome.tabs.discard this
	// CI Chromium gave the tab a new id, so the relay's id was missing from the hello, which is another path. The page,
	// its session and its console event are real. `snapshot`/`hello` hold the worker's own hello until the fixture
	// closes, and `injectHello` sends its builder's hello for that socket, listing the same tab id as discarded.
	// No debugger detach is fabricated here. Predicted at the fix head: replay delivers the log before retirement.
	it("delivers a background page's event before retiring the session of a tab discarded before the snapshot", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/first`);
			expect(await chromeTab(fixture, tabId)).toEqual({ active: false });
			const sessionId = await attachPage(fixture, client, tabId);
			expect((await client.call("Runtime.enable", {}, sessionId)).error).toBeUndefined();
			await workerOp(fixture, { op: "arm", gate: "snapshot" });
			await workerOp(fixture, { op: "arm", gate: "hello" });
			await redial(fixture, "discarded-logged");
			await workerOp(fixture, { op: "held", gate: "snapshot" });
			const line = "background page logged before discard";
			await page.evaluate(text => console.log(text), line);
			await workerOp(fixture, { op: "sent", text: line });
			expect(await workerOp(fixture, { op: "injectHello", discardedTabId: tabId })).toEqual({});
			const seen = client.messages.flatMap(message => {
				if (message.sessionId === sessionId && message.method === "Runtime.consoleAPICalled") {
					return message.params?.args?.[0]?.value === line ? ["log"] : [];
				}
				if (message.method === "Target.detachedFromTarget" && message.params?.sessionId === sessionId) {
					return ["session retired"];
				}
				return [];
			});
			expect(seen).toEqual(["log", "session retired"]);
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);

	// B8 — Source-derived prediction, not a run: at 30f6bae0 the first-command success assertion fails.
	// bridge.ts:2202-2206 sets attached after the detach; navigation clears refusal (:1810), so :2191 skips the fresh
	// attach and Chrome rejects the command. Forced schedule: `attachAnswer` holds Chrome's success; `dismissDebugger`
	// really detaches, then fabricates canceled_by_user. No Chrome-originated user cancellation is observed here.
	// Retained guards first, predicted to pass at the before-control: the real foreign-frame refusal still stands, as
	// does an injected already-attached refusal on a tab the extension does not hold (background.ts:278-283).
	// Removing only `if (!ours) throw error;` loses the latter refusal; it is not this row's failing before-control.
	// Predicted at the fix head: both retained refusal guards and the command after a new attachment pass.
	it("attaches again after navigation when a cancelled attach's successful answer arrives late", async () => {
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
			// Baseline guard relocated here: use the real refusal from another extension's frame.
			{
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
				await page.close();
				await workerOp(fixture, { op: "synced" });
			}
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = (await secondTabId(fixture)) as number;
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/first`);
			await workerOp(fixture, { op: "synced" });
			const unheld = fixture.server.bridge.listTargets().find(target => target.url === `${fixture.origin}/first`);
			if (!unheld) throw new Error("The relay lists no refusal-control tab");
			const refusal = `Another debugger is already attached to the tab with id: ${chromeTabId(unheld.id)}.`;
			await workerOp(fixture, { op: "refuseAttach", error: refusal });
			const refused = await client.call("Target.attachToTarget", { targetId: unheld.id, flatten: true });
			expect(refused.error?.message).toContain(refusal);
			expect(fixture.server.bridge.listTargets().map(target => target.id)).not.toContain(unheld.id);
			const target = fixture.server.bridge.listTargets().find(target => chromeTabId(target.id) === tabId);
			await workerOp(fixture, { op: "arm", gate: "attachAnswer" });
			const attaching = client.call("Target.attachToTarget", { targetId: target?.id, flatten: true });
			await workerOp(fixture, { op: "held", gate: "attachAnswer" });
			expect(await workerOp(fixture, { op: "dismissDebugger", tabId })).toEqual({});
			await workerOp(fixture, { op: "synced" });
			await workerOp(fixture, { op: "pass", gate: "attachAnswer" });
			await attaching;
			const newer = `${fixture.origin}/login?who=reattached`;
			await page.goto(newer);
			await workerOp(fixture, {
				op: "sent",
				text: `{"t":"tabUpdated","tab":{"tabId":${tabId},"url":"${newer}","title":"Login reattached"`,
			});
			await workerOp(fixture, { op: "synced" });
			const sessionId = await attachPage(fixture, client, tabId);
			const firstCommand = await client.call("Runtime.evaluate", { expression: "document.title" }, sessionId);
			expect(firstCommand.error).toBeUndefined();
			expect(firstCommand).toMatchObject({ result: { result: { value: "Login reattached" } } });
		} finally {
			client.close();
			await fixture.close();
			await fs.rm(otherDir, { recursive: true, force: true });
		}
	}, 60_000);

	// Existing startup fix, supplied differently here: the worker opens its one native port synchronously
	// (`connectRelay`), and it has no relay settings to redial on. Forced schedule: `snapshot`/`hello` hold the first
	// link's hello while the keepalive alarm connects again, and the worker's own first write of its instance id lands.
	// Expected: one port and one hello at startup, no self-relink, then one new link and hello only once the relay
	// drops the link. The first hello goes out only after the worker's first storage reads, so the row lets it go with
	// `pass` and waits for the relay to read it, never syncing before it.
	it("shares overlapping startup connects and relinks only when the relay drops the link", async () => {
		const hellos = helloWatch();
		const fixture = await launchRelayFixture(hellos.log, [], true);
		try {
			await workerOp(fixture, { op: "held", gate: "snapshot" });
			await workerOp(fixture, { op: "connectAgain" });
			expect(await workerOp(fixture, { op: "connectionCounts" })).toEqual({ ports: 1, hellos: 0 });
			expect(fixture.links()).toBe(1);
			await workerOp(fixture, { op: "pass", gate: "snapshot" });
			await workerOp(fixture, { op: "held", gate: "hello" });
			await workerOp(fixture, { op: "connectAgain" });
			expect(await workerOp(fixture, { op: "connectionCounts" })).toEqual({ ports: 1, hellos: 0 });
			const helloed = hellos.next();
			await workerOp(fixture, { op: "pass", gate: "hello" });
			await helloed;
			await workerOp(fixture, { op: "initializationChanged" });
			await workerOp(fixture, { op: "synced" });
			expect(await workerOp(fixture, { op: "connectionCounts" })).toEqual({ ports: 1, hellos: 1 });
			expect(fixture.links()).toBe(1);
			const relinked = hellos.next();
			await redial(fixture, "relay-dropped-link");
			await relinked;
			await workerOp(fixture, { op: "synced" });
			expect(await workerOp(fixture, { op: "connectionCounts" })).toEqual({ ports: 1, hellos: 2 });
			expect(fixture.links()).toBe(2);
		} finally {
			await fixture.close();
		}
	}, 60_000);
});
