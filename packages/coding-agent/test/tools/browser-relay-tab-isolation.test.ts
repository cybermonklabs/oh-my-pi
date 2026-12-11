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
import { acquireBrowser, type BrowserHandle, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { unpackedExtensionId } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { waitForRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { FOREIGN_FRAME_REFUSAL, type TabSnapshot } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import {
	type RelayServer,
	type RelayServerOptions,
	startRelayServer,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import type {
	WorkerInbound,
	WorkerInitPayload,
	WorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	acquireTab,
	type AcquireTabResult,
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
 * detach does not fire `onDetach`, so `dismissDebugger` calls the listener with `reason` (default `canceled_by_user`).
 * `testRefuseRemoves` makes that many `chrome.tabs.remove` calls reject first, and `testRefuseAttach` makes the next
 * `chrome.debugger.attach` reject with that error, as Chrome's refusals do.
 * A row arms a gate (`arm`) to hold the worker's next hello before it reads the tabs (`snapshot`) or once it is built
 * (`hello`), its next debugger attach call (`attach`), or an API answer (`tabsGet`, `tabsCreate`, `attachAnswer`).
 * `held` waits until the step reaches the gate; the create and attach answer gates wait for Chrome's success first.
 * `release` lets it go and returns once the relay has
 * read whatever it sent, which it shows by answering a ping, as it does only on a socket whose hello it has read;
 * `synced` returns so for whatever the worker has sent so far, and `pass` lets a gate go and returns once the step has
 * finished. `sent` waits until the worker has sent a message containing `text` since a gate was armed.
 * `injectHello` sends, on the worker's last socket, a hello its own builder makes with tab `discardedTabId` marked
 * discarded, which Chrome did not do, then returns as `synced` does. It answers `{ error }` if the tab is not listed.
 * With `holdStartupSettings`, the fixture returns before its handshake; `settings` holds all startup settings reads,
 * and `snapshot`/`hello` start armed. Startup ops invoke another connect caller, await connect calls and the actual
 * instance-id storage event, and report socket/hello counts without waiting on a clock.
 * `group` is the relay's tab grouping: off unless a row asks for it, so a claimed tab sends no group RPC. A gate named
 * `rpc:<op>` holds the relay's next RPC of that op once it reached the worker's socket, before the worker's handler
 * reads anything; `heldRpc` answers the held frame, and `release` hands that frame unchanged to the actual handler, on
 * the socket it came in on. `rpcResult` waits for the worker's answer to RPC `id`, `groupCalls` lists the group and
 * ungroup calls the worker made to Chrome, and `releaseGates` lets every gate go.
 */
async function launchRelayFixture(
	log?: (message: string, data?: Record<string, unknown>) => void,
	extensions: string[] = [],
	holdStartupSettings = false,
	group: RelayServerOptions["group"] = false,
): Promise<RelayFixture> {
	const port = await findFreeCdpPort();
	const server = startRelayServer({ port, group, log });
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
const testConnections = [];
const testInitializationChanged = Promise.withResolvers();
if (${holdStartupSettings}) {
	testArm("settings", true);
	testArm("snapshot");
	testArm("hello");
	const testStorageGet = chrome.storage.local.get.bind(chrome.storage.local);
	chrome.storage.local.get = keys => {
		if (keys && typeof keys === "object" && "port" in keys && "token" in keys) {
			return testGate("settings", () => testStorageGet(keys));
		}
		return testStorageGet(keys);
	};
	const testConnect = connect;
	connect = (...args) => {
		const pending = testConnect(...args);
		testConnections.push(pending);
		return pending;
	};
	const testRegisterStorageChange = chrome.storage.onChanged.addListener.bind(chrome.storage.onChanged);
	chrome.storage.onChanged.addListener = listener => testRegisterStorageChange((changes, area) => {
		const answer = listener(changes, area);
		if (area === "local" && "relayInstanceId" in changes) testInitializationChanged.resolve();
		return answer;
	});
}
const testBuildHello = buildHello;
buildHello = async (...args) => {
	const hello = await testGate("snapshot", () => testBuildHello(...args));
	return await testGate("hello", async () => hello);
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
// The group and ungroup calls the worker makes to Chrome, in order, for the groupCalls op.
const testGroupCalls = [];
const testTabsGroup = chrome.tabs.group.bind(chrome.tabs);
chrome.tabs.group = options => {
	testGroupCalls.push({ op: "group", tabIds: [].concat(options.tabIds) });
	return testTabsGroup(options);
};
const testTabsUngroup = chrome.tabs.ungroup.bind(chrome.tabs);
chrome.tabs.ungroup = tabIds => {
	testGroupCalls.push({ op: "ungroup", tabIds: [].concat(tabIds) });
	return testTabsUngroup(tabIds);
};
// A relay RPC whose op has an armed gate named rpc:<op> waits here, after it reached the worker's socket and before the
// handler reads anything; once released, the handler gets the frame unchanged, on the socket it came in on.
const testHeldRpcs = new Map();
const testHandleRelayMessage = handleRelayMessage;
handleRelayMessage = (socket, raw) => {
	let rpc = null;
	try {
		rpc = JSON.parse(raw);
	} catch {}
	const name = rpc && rpc.t === "rpc" ? "rpc:" + rpc.op : "";
	const gate = testGates.get(name);
	if (!gate || gate.passed) return testHandleRelayMessage(socket, raw);
	testHeldRpcs.set(name, rpc);
	void testGate(name, async () => testHandleRelayMessage(socket, raw));
};
// The socket the worker opened last, and what its sockets sent once a gate was armed.
let testSocket = null;
let testSocketCount = 0;
const testSent = [];
const testSentWaiters = [];
const TestWebSocket = WebSocket;
WebSocket = class extends TestWebSocket {
	constructor(url) {
		super(url);
		testSocket = this;
		testSocketCount++;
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
		testArm(message.gate, Boolean(message.repeat));
		respond({});
	} else if (message.op === "connectAgain") {
		void connect();
		respond({});
	} else if (message.op === "closeSocket") {
		const socket = testSocket;
		const sequence = testSocketCount;
		if (!socket || socket.readyState !== TestWebSocket.OPEN) {
			respond({ error: "the fixture has no open native socket", sequence });
			return;
		}
		socket.addEventListener("close", () => respond({ sequence, closed: true }), { once: true });
		TestWebSocket.prototype.close.call(socket);
		return true;
	} else if (message.op === "connectionsSettled") {
		Promise.all(testConnections).then(() => respond({}));
		return true;
	} else if (message.op === "initializationChanged") {
		testInitializationChanged.promise.then(() => respond({}));
		return true;
	} else if (message.op === "connectionCounts") {
		respond({ sockets: testSocketCount, hellos: testSent.filter(data => JSON.parse(data).t === "hello").length });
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
	} else if (message.op === "injectHello") {
		const socket = testSocket;
		testBuildHello(socket).then(hello => {
			const listed = hello.tabs.find(tab => tab.tabId === message.discardedTabId);
			if (!listed) return respond({ error: "the hello lists no tab " + message.discardedTabId });
			listed.discarded = true;
			socket.send(JSON.stringify(hello));
			testSynced(respond);
		}, error => respond({ error: String(error) }));
		return true;
	} else if (message.op === "heldRpc") {
		respond(testHeldRpcs.get(message.gate) ?? null);
	} else if (message.op === "rpcResult") {
		const find = () =>
			testSent.map(data => JSON.parse(data)).find(frame => frame.t === "rpcResult" && frame.id === message.id);
		if (find()) respond(find());
		else testSentWaiters.push({ text: '"t":"rpcResult","id":' + message.id + ",", resolve: () => respond(find()) });
		return true;
	} else if (message.op === "groupCalls") {
		respond(testGroupCalls.slice());
	} else if (message.op === "releaseGates") {
		for (const gate of testGates.values()) gate.release.resolve();
		respond({});
	}
});
${background.replace(defaultPort, `var DEFAULT_PORT = ${port};`)}`,
		);
		const { browser, inExtension } = await launchBrowser();
		const cdpUrl = `http://127.0.0.1:${port}`;
		// Finish the extension hello before the native CDP client attaches to the sentinel.
		if (!holdStartupSettings) {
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
			const nativeClose = await Promise.race([workerOp(fixture, { op: "closeSocket" }), acquisitionFailed.promise]);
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
/** A CDP client of the fixture's relay, in this process; with `claim`, it claims that target as the tab worker does. */
function relayClient(fixture: RelayFixture, claim?: string): RelayClient {
	const bridge = fixture.server.bridge;
	const messages: CdpMessage[] = [];
	const replies = new Map<number, (reply: CdpMessage) => void>();
	const connId = bridge.cdpConnected(
		{
			send(text) {
				const message = JSON.parse(text) as CdpMessage;
				messages.push(message);
				if (message.id !== undefined) replies.get(message.id)?.(message);
			},
			close() {},
		},
		claim,
	);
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

describe.skipIf(!CHROMIUM_AVAILABLE)("relay extension redial", () => {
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

	// Existing startup fix, not a new fix: source-derived prediction, not a run. At its 9058ab9d before-control,
	// the first socket-count assertion fails: background.ts:323-327 lets both callers dial while loadSettings waits.
	// Its :412-416 also redials on ensureInstanceId's own local-storage write (:50-58); the second count guards that.
	// Forced schedule: the repeated `settings` gate overlaps startup callers; `snapshot`/`hello` separate the socket
	// opens from the actual instance-id initialization event. No detach or storage event is fabricated.
	// Predicted at 30f6bae0 and the fix head: one startup socket/hello, no self-redial, then one genuine settings redial
	// (background.ts:372-378,478-489). This row covers the initial connection fix, not a later before-control.
	it("shares overlapping startup connects and redials only when relay settings change", async () => {
		const hellos = helloWatch();
		const fixture = await launchRelayFixture(hellos.log, [], true);
		try {
			await workerOp(fixture, { op: "held", gate: "settings" });
			await workerOp(fixture, { op: "connectAgain" });
			await workerOp(fixture, { op: "pass", gate: "settings" });
			await workerOp(fixture, { op: "connectionsSettled" });
			await workerOp(fixture, { op: "held", gate: "snapshot" });
			expect(await workerOp(fixture, { op: "connectionCounts" })).toEqual({ sockets: 1, hellos: 0 });
			await workerOp(fixture, { op: "pass", gate: "snapshot" });
			await workerOp(fixture, { op: "held", gate: "hello" });
			await workerOp(fixture, { op: "initializationChanged" });
			await workerOp(fixture, { op: "connectionsSettled" });
			expect(await workerOp(fixture, { op: "connectionCounts" })).toEqual({ sockets: 1, hellos: 0 });
			await workerOp(fixture, { op: "release", gate: "hello" });
			expect(await workerOp(fixture, { op: "connectionCounts" })).toEqual({ sockets: 1, hellos: 1 });
			const helloed = hellos.next();
			await redial(fixture, "changed-startup-settings");
			await helloed;
			await workerOp(fixture, { op: "connectionsSettled" });
			await workerOp(fixture, { op: "synced" });
			expect(await workerOp(fixture, { op: "connectionCounts" })).toEqual({ sockets: 2, hellos: 2 });
		} finally {
			await fixture.close();
		}
	}, 60_000);
});

// ---- RC-G1 and RC-G2 in real Chrome (table v19, Table 4D; fork section 5, item 3) ----
//
// The installed extension in headless Chromium, with grouping on. A gate holds the relay's group or ungroup RPC once it
// reached the worker's socket and before the worker's handler reads anything; the row moves the real tab into a user
// group titled "research", releases the unchanged frame to the actual handler, and waits for the handler's answer
// before it reads Chrome's membership. Predictions are source-derived at H8 (d2196fcd), not run results.

const RELAY_GROUP = { title: "omp", color: "cyan" };

/** A relay RPC a fixture gate holds (`heldRpc`). */
interface HeldRpc {
	id: number;
	op: string;
	tabIds?: number[];
}

/** A group or ungroup call the fixture's worker made to Chrome (`groupCalls`). */
interface GroupCall {
	op: "group" | "ungroup";
	tabIds: number[];
}

/** Opens the fixture site's `path` in a new tab; resolves with its Chrome tab id and target once the relay lists it. */
async function openListedTab(fixture: RelayFixture, path: string): Promise<{ tabId: number; targetId: string }> {
	const page = await fixture.browser.newPage();
	await page.goto(`${fixture.origin}${path}`);
	const find = `tabs => tabs.find(tab => tab.url.endsWith(${JSON.stringify(path)})).id`;
	const tabId = (await fixture.inExtension(`chrome.tabs.query({}).then(${find})`)) as number;
	await workerOp(fixture, { op: "synced" });
	const target = fixture.server.bridge.listTargets().find(listed => chromeTabId(listed.id) === tabId);
	if (!target) throw new Error(`The relay lists no tab at ${path}`);
	return { tabId, targetId: target.id };
}

/** Chrome's group of tab `tabId` and that group's title; the title is null when the tab is in no group. */
async function chromeGroupOf(fixture: RelayFixture, tabId: number): Promise<unknown> {
	const title = "tab.groupId === -1 ? null : (await chrome.tabGroups.get(tab.groupId)).title";
	return await fixture.inExtension(
		`chrome.tabs.get(${tabId}).then(async tab => ({ groupId: tab.groupId, title: ${title} }))`,
	);
}

/** The user puts Chrome's tab `tabId` into a new group titled "research"; resolves with that group's id. */
async function moveToResearch(fixture: RelayFixture, tabId: number): Promise<unknown> {
	const update = `groupId => chrome.tabGroups.update(groupId, { title: "research" }).then(() => groupId)`;
	return await fixture.inExtension(`chrome.tabs.group({ tabIds: [${tabId}] }).then(${update})`);
}

/**
 * Lets every gate go, even if setup failed before the row recorded its held RPC id, then waits for a known id's answer.
 * The wait is bounded at 5s because a worker whose socket is gone never answers, and the fixture must still close.
 */
async function settleHeldRpc(fixture: RelayFixture, id: number | undefined): Promise<void> {
	await workerOp(fixture, { op: "releaseGates" });
	if (id === undefined) return;
	await Promise.race([workerOp(fixture, { op: "rpcResult", id }), Bun.sleep(5_000)]);
}

// Causal for Fix-RC-G1. Predicted at H8: fails at the first assertion. The installed groupTabs (Asset:207-242) groups
// the held request's tab, though it now sits in "research".
it.skipIf(!CHROMIUM_AVAILABLE)(
	"RC-G1-real-chrome / held group: a tab the user moved into a group before the handler read it stays there",
	async () => {
		const fixture = await launchRelayFixture(undefined, [], false, RELAY_GROUP);
		let client: RelayClient | undefined;
		let unanswered: number | undefined;
		try {
			const { tabId, targetId } = await openListedTab(fixture, "/first");
			await workerOp(fixture, { op: "arm", gate: "rpc:group" });
			// The tab worker's claim (`/cdp?claim=`) makes the relay send its group RPC.
			client = relayClient(fixture, targetId);
			await workerOp(fixture, { op: "held", gate: "rpc:group" });
			const held = (await workerOp(fixture, { op: "heldRpc", gate: "rpc:group" })) as HeldRpc;
			unanswered = held.id;
			expect(held.tabIds).toEqual([tabId]);
			const research = await moveToResearch(fixture, tabId);
			await workerOp(fixture, { op: "release", gate: "rpc:group" });
			const answer = await workerOp(fixture, { op: "rpcResult", id: held.id });
			unanswered = undefined;
			const calls = (await workerOp(fixture, { op: "groupCalls" })) as GroupCall[];
			expect(calls.filter(call => call.op === "group" && call.tabIds.includes(tabId))).toEqual([]);
			expect(await chromeGroupOf(fixture, tabId)).toEqual({ groupId: research, title: "research" });
			expect(answer).toEqual({ t: "rpcResult", id: held.id, ok: true, result: { grouped: {} } });
		} finally {
			try {
				await settleHeldRpc(fixture, unanswered);
			} finally {
				try {
					client?.close();
				} finally {
					await fixture.close();
				}
			}
		}
	},
	60_000,
);

// Causal for Fix-RC-G2. Predicted at H8: fails at the first assertion. The installed ungroup handler (Asset:376-378)
// ungroups the held request's tab, though it now sits in "research". The user's cancel is a forced schedule: the
// fixture really detaches the debugger, then calls the worker's own onDetach listener with canceled_by_user. This row
// claims no Chrome-originated cancellation.
it.skipIf(!CHROMIUM_AVAILABLE)(
	"RC-G2-real-chrome / held ungroup: a tab the user moved from the relay group into a user group stays there",
	async () => {
		const grouped = Promise.withResolvers<void>();
		let tabId = 0;
		const log = (message: string, data?: Record<string, unknown>) => {
			const answered = message === "grouped tabs" ? data?.grouped : undefined;
			if (typeof answered === "object" && answered !== null && String(tabId) in answered) grouped.resolve();
		};
		const fixture = await launchRelayFixture(log, [], false, RELAY_GROUP);
		let client: RelayClient | undefined;
		let unanswered: number | undefined;
		try {
			const listed = await openListedTab(fixture, "/second");
			tabId = listed.tabId;
			// The claim groups the tab, and the relay accepts Chrome's answer; the attach gives the tab the debugger the
			// user then cancels.
			client = relayClient(fixture, listed.targetId);
			await grouped.promise;
			expect(await chromeGroupOf(fixture, tabId)).toEqual({ groupId: expect.any(Number), title: "omp" });
			await attachPage(fixture, client, tabId);
			await workerOp(fixture, { op: "arm", gate: "rpc:ungroup" });
			expect(await workerOp(fixture, { op: "dismissDebugger", tabId })).toEqual({});
			await workerOp(fixture, { op: "held", gate: "rpc:ungroup" });
			const held = (await workerOp(fixture, { op: "heldRpc", gate: "rpc:ungroup" })) as HeldRpc;
			unanswered = held.id;
			expect(held.tabIds).toEqual([tabId]);
			const research = await moveToResearch(fixture, tabId);
			await workerOp(fixture, { op: "release", gate: "rpc:ungroup" });
			const answer = await workerOp(fixture, { op: "rpcResult", id: held.id });
			unanswered = undefined;
			const calls = (await workerOp(fixture, { op: "groupCalls" })) as GroupCall[];
			expect(calls.filter(call => call.op === "ungroup" && call.tabIds.includes(tabId))).toEqual([]);
			expect(await chromeGroupOf(fixture, tabId)).toEqual({ groupId: research, title: "research" });
			expect(answer).toEqual({ t: "rpcResult", id: held.id, ok: true, result: {} });
		} finally {
			try {
				await settleHeldRpc(fixture, unanswered);
			} finally {
				try {
					client?.close();
				} finally {
					await fixture.close();
				}
			}
		}
	},
	60_000,
);
