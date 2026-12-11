/**
 * OMP Browser Relay — MV3 service worker.
 *
 * Dumb pipe by design: all CDP orchestration lives in the relay server. This
 * worker (1) keeps a websocket to the relay, (2) executes its RPCs against
 * `chrome.debugger`/`chrome.tabs`, and (3) streams tab + debugger events back.
 *
 * Service-worker lifetime: the open websocket plus a periodic ping keeps the
 * worker alive while connected (Chrome 116+); a chrome.alarms tick revives it
 * and re-dials after Chrome reaps it while disconnected.
 */
import {
	ALREADY_ATTACHED,
	DOWNLOADS_PROTOCOL_VERSION,
	EXTENSION_RELOAD_PROTOCOL_VERSION,
	type ExtToRelayMessage,
	type FoundDownload,
	isTabEvent,
	type RelayToExtMessage,
	type TabSnapshot,
} from "../../coding-agent/src/tools/browser/relay/protocol";
import { ownedDebuggerTabs, ownsDebugger } from "./debugger-ownership";
import { DownloadPairing } from "./download-pairing";
import { pastForeignFrames } from "./foreign-frames";

const DEFAULT_PORT = 9224;
const PING_INTERVAL_MS = 20_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;
const REMOVE_TAB_ATTEMPTS = 3;
const REMOVE_TAB_RETRY_MS = 500;

/**
 * The omp version that installed this script, declared by the line the installer puts above it
 * (`stampRelayExtensionScript`); undeclared in an unstamped build. Read from the script, not the manifest:
 * after the files change, a Chrome restart re-reads manifest.json but keeps running the old service worker.
 */
declare const OMP_INSTALL_VERSION: string | undefined;

let ws: WebSocket | null = null;
/** The dial in flight; `ws` is set only once it has read the settings. */
let dialing: Promise<void> | null = null;
let reconnectDelay = RECONNECT_MIN_MS;
let pingTimer: NodeJS.Timeout | null = null;
const relayInitiatedDetachTabs = new Set<number>();

/**
 * Stable per-install browser identity, persisted in `chrome.storage.local` and
 * sent in every hello. The relay namespaces tab registries per instance, so
 * several browsers can share one relay and a service-worker restart keeps the
 * browser's tab registry instead of replacing another browser's connection.
 */
let instanceId: string | null = null;
async function ensureInstanceId(): Promise<string> {
	if (instanceId) return instanceId;
	const key = "relayInstanceId";
	const stored = await chrome.storage.local.get({ [key]: "" });
	const existing = stored[key];
	instanceId = typeof existing === "string" && existing.length > 0 ? existing : crypto.randomUUID();
	await chrome.storage.local.set({ [key]: instanceId } as Record<string, string>);
	return instanceId;
}

/**
 * Identity of this browser run, in `chrome.storage.session`. Chrome clears it on restart, when it also reuses tab
 * ids, so the relay retires the previous run's targets instead of resolving an old target id to a new tab. An
 * extension reload clears it too: omp then loses its handles to the tabs it opened, which stay open.
 */
let browserSession: Promise<string> | null = null;
function ensureBrowserSession(): Promise<string> {
	browserSession ??= (async () => {
		const key = "relayBrowserSession";
		const stored = await chrome.storage.session.get({ [key]: "" });
		const existing = stored[key];
		if (typeof existing === "string" && existing.length > 0) return existing;
		const created = crypto.randomUUID();
		await chrome.storage.session.set({ [key]: created } as Record<string, string>);
		return created;
	})();
	return browserSession;
}

interface RelaySettings {
	port: number;
	token: string;
}

async function loadSettings(): Promise<RelaySettings> {
	const stored = await chrome.storage.local.get({ port: DEFAULT_PORT, token: "" });
	const port = Number(stored.port);
	return {
		port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT,
		token: typeof stored.token === "string" ? stored.token : "",
	};
}

function snapshot(tab: ChromeTab): TabSnapshot | null {
	if (tab.id === undefined) return null;
	return {
		tabId: tab.id,
		url: tab.url ?? tab.pendingUrl ?? "",
		title: tab.title ?? "",
		active: tab.active,
		discarded: tab.discarded === true,
		windowId: tab.windowId,
		pinned: tab.pinned,
		groupId: tab.groupId,
	};
}

/** Title of the omp tab group; mirrored to session storage so a restarted service worker can still dissolve it. */
let ompGroupTitle: string | null = null;

/**
 * Serialize group mutations. Chrome's query→group→set-title sequence is not
 * atomic: two concurrent runs both miss the not-yet-titled group and mint
 * duplicate "omp" groups in the same window.
 */
let groupOps: Promise<unknown> = Promise.resolve();
function enqueueGroupOp<T>(fn: () => Promise<T>): Promise<T> {
	const result = groupOps.then(fn, fn);
	groupOps = result.catch(() => {});
	return result;
}

/** Move tabs into the per-window omp group, creating or reusing it by title. */
async function groupTabs(tabIds: number[], title: string, color: string): Promise<{ grouped: Record<string, number> }> {
	ompGroupTitle = title;
	void chrome.storage.session.set({ ompGroupTitle: title });
	const byWindow = new Map<number, number[]>();
	for (const tabId of tabIds) {
		try {
			const tab = await chrome.tabs.get(tabId);
			// Grouping silently unpins; never touch pinned tabs.
			if (tab.pinned || tab.id === undefined) continue;
			const bucket = byWindow.get(tab.windowId) ?? [];
			bucket.push(tab.id);
			byWindow.set(tab.windowId, bucket);
		} catch {
			// Tab already closed.
		}
	}
	const grouped: Record<string, number> = {};
	for (const [windowId, ids] of byWindow) {
		const existing = await chrome.tabGroups.query({ title, windowId });
		let groupId: number;
		if (existing[0]) {
			groupId = existing[0].id;
			// Heal duplicate same-title groups left behind by older races.
			for (const dupe of existing.slice(1)) {
				const dupeTabs = await chrome.tabs.query({ groupId: dupe.id });
				const dupeIds = dupeTabs.map(tab => tab.id).filter(id => id !== undefined);
				if (dupeIds.length > 0) await chrome.tabs.group({ tabIds: dupeIds, groupId });
			}
			await chrome.tabs.group({ tabIds: ids, groupId });
		} else {
			groupId = await chrome.tabs.group({ tabIds: ids });
		}
		await chrome.tabGroups.update(groupId, { title, color });
		for (const id of ids) grouped[String(id)] = groupId;
	}
	return { grouped };
}

/** Dissolve every omp-titled group (relay disconnected or asked us to release tabs). */
async function restoreGroups(): Promise<void> {
	if (!ompGroupTitle) {
		// Service worker restarted since the last group op; recover the title.
		const stored = await chrome.storage.session.get({ ompGroupTitle: "" }).catch(() => ({ ompGroupTitle: "" }));
		ompGroupTitle = typeof stored.ompGroupTitle === "string" && stored.ompGroupTitle ? stored.ompGroupTitle : null;
	}
	if (!ompGroupTitle) return;
	const groups = await chrome.tabGroups.query({ title: ompGroupTitle }).catch(() => []);
	for (const group of groups) {
		const tabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
		const ids = tabs.map(tab => tab.id).filter(id => id !== undefined);
		if (ids.length > 0) await chrome.tabs.ungroup(ids).catch(() => {});
	}
}

/** How many tab events each socket has sent; its hello says how many of them came before it read the tabs. */
const tabEventsSent = new WeakMap<WebSocket, number>();
/**
 * Orders moments that run in different tasks: a tab event or activation firing, and a socket's tab query answering. Each
 * takes the next number where it runs, and the worker runs one task or reaction at a time, so the smaller number came
 * first.
 */
let moment = 0;
/** The moment each socket's tab query answered (see {@link buildHello}). */
const tabsReadAt = new WeakMap<WebSocket, number>();
/** The moment of each open tab's newest event: an activation's report is current only while that event is its own. */
const tabRevision = new Map<number, number>();
/** The moment of the newest activation in each window whose activation report still waits on Chrome's answer. */
const windowActivation = new Map<number, number>();

/** Send `msg` on `socket`, the one in use unless named, if it is open; a tab event counts toward that socket's hello. */
function post(msg: ExtToRelayMessage, socket = ws): void {
	if (socket?.readyState !== WebSocket.OPEN) return;
	socket.send(JSON.stringify(msg));
	if (isTabEvent(msg)) tabEventsSent.set(socket, (tabEventsSent.get(socket) ?? 0) + 1);
}

/** Answers only on this extension's own attachment: `getTargets` reports DevTools' and other extensions' too. */
function probeDebugger(tabId: number): Promise<unknown> {
	return chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo");
}

/** Chrome can refuse a tab close for a moment (a tab being dragged, an unload in progress); try again before failing. */
async function removeTab(tabId: number): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await chrome.tabs.remove(tabId);
			return;
		} catch (error) {
			// Already closed: the close the relay asked for has happened.
			if (/No tab with id/.test(String(error))) return;
			if (attempt >= REMOVE_TAB_ATTEMPTS) throw error;
			const pause = Promise.withResolvers<void>();
			setTimeout(pause.resolve, REMOVE_TAB_RETRY_MS);
			await pause.promise;
		}
	}
}

async function setBadge(connected: boolean): Promise<void> {
	try {
		await chrome.action.setBadgeText({ text: connected ? "on" : "off" });
		await chrome.action.setBadgeBackgroundColor({ color: connected ? "#1a7f37" : "#8b8b8b" });
	} catch {
		// Badge is cosmetic; never let it break the relay loop.
	}
}

/** The hello that `socket` sends: the tabs, and which of them this extension's debugger holds. */
async function buildHello(socket: WebSocket): Promise<ExtToRelayMessage> {
	// The tab events the socket sent before Chrome answered the query are older than its answer. Count them, and mark
	// the moment, in the answer's own reaction, a microtask: no tab listener can post first, since each runs in a task
	// of its own.
	let tabEventsBeforeSnapshot = 0;
	const [tabs, targets] = await Promise.all([
		chrome.tabs.query({}).then(tabs => {
			tabEventsBeforeSnapshot = tabEventsSent.get(socket) ?? 0;
			tabsReadAt.set(socket, ++moment);
			return tabs;
		}),
		chrome.debugger.getTargets(),
	]);
	const snapshots: TabSnapshot[] = [];
	for (const tab of tabs) {
		const snap = snapshot(tab);
		if (snap) snapshots.push(snap);
	}
	const attachedTabIds = await ownedDebuggerTabs(targets, probeDebugger);
	const versionMatch = /Chrome\/[\d.]+/.exec(navigator.userAgent);
	return {
		t: "hello",
		instanceId: await ensureInstanceId(),
		browserSession: await ensureBrowserSession(),
		userAgent: navigator.userAgent,
		browserVersion: versionMatch?.[0] ?? "Chrome/unknown",
		discardedTabsProtocol: 1, // Keep in sync with the relay protocol version.
		ompVersion: typeof OMP_INSTALL_VERSION === "string" ? OMP_INSTALL_VERSION : undefined,
		reloadProtocol: EXTENSION_RELOAD_PROTOCOL_VERSION,
		downloadsProtocol: DOWNLOADS_PROTOCOL_VERSION,
		tabs: snapshots,
		attachedTabIds,
		tabEventsBeforeSnapshot,
	};
}

/** Run one relay RPC; `origin` is the socket it came in on, which alone can carry its answer. */
async function runRpc(msg: Extract<RelayToExtMessage, { t: "rpc" }>, origin: WebSocket): Promise<unknown> {
	switch (msg.op) {
		case "attach": {
			const attach = () => chrome.debugger.attach({ tabId: msg.tabId }, "1.3");
			try {
				await (msg.clearForeignFrames ? pastForeignFrames(msg.tabId, attach) : attach());
			} catch (error) {
				// An attach whose socket closed still runs, and can attach after a newer socket's hello read the tab as
				// unattached: Chrome then refuses the relay's retry as already attached. Take that attachment when the probe
				// shows it is this extension's. Every other refusal stands, one by policy among them, and so does this one
				// where the probe fails, as on a tab only another debugger holds.
				if (!ALREADY_ATTACHED.test(String(error))) throw error;
				const ours = await ownsDebugger(msg.tabId, probeDebugger);
				if (!ours) throw error;
			}
			return {};
		}
		case "detach":
			relayInitiatedDetachTabs.add(msg.tabId);
			try {
				await chrome.debugger.detach({ tabId: msg.tabId });
				return {};
			} catch (error) {
				relayInitiatedDetachTabs.delete(msg.tabId);
				throw error;
			}
		case "send": {
			const send = () =>
				chrome.debugger.sendCommand(
					msg.sessionId ? { tabId: msg.tabId, sessionId: msg.sessionId } : { tabId: msg.tabId },
					msg.method,
					msg.params,
				);
			return await (msg.clearForeignFrames ? pastForeignFrames(msg.tabId, send) : send());
		}
		case "createTab": {
			const tab = await chrome.tabs.create({ url: msg.url, active: msg.active ?? true });
			const snap = snapshot(tab);
			if (!snap) throw new Error("created tab has no id");
			// The relay failed this call when its socket closed, so nobody learns this tab's id to close it later.
			if (origin.readyState !== WebSocket.OPEN) void removeTab(snap.tabId).catch(() => {});
			return { tab: snap };
		}
		case "removeTab":
			await removeTab(msg.tabId);
			return {};
		case "activateTab": {
			const tab = await chrome.tabs.get(msg.tabId);
			await chrome.windows.update(tab.windowId, { focused: true });
			await chrome.tabs.update(msg.tabId, { active: true });
			return {};
		}
		case "group":
			return await enqueueGroupOp(() => groupTabs(msg.tabIds, msg.title, msg.color));
		case "ungroup":
			await enqueueGroupOp(() => chrome.tabs.ungroup(msg.tabIds).catch(() => {}));
			return {};
		case "findDownload": {
			const id = downloads.idFor(msg.guid);
			const [item] = id === undefined ? [] : await chrome.downloads.search({ id });
			if (item && item.state !== "in_progress") downloads.forget(msg.guid);
			const found: FoundDownload = item ? { filename: item.filename, state: item.state } : null;
			return found;
		}
	}
}

function handleRelayMessage(socket: WebSocket, raw: string): void {
	let msg: RelayToExtMessage;
	try {
		msg = JSON.parse(raw) as RelayToExtMessage;
	} catch {
		return;
	}
	if (msg.t === "pong") return;
	if (msg.t === "reload") {
		// The relay rewrote this extension's files; reloading re-reads them (a Chrome restart would not).
		chrome.runtime.reload();
		return;
	}
	// Answer only on the socket the RPC came in on: RPC ids are local to that connection, and the relay already
	// failed the call when it closed.
	void runRpc(msg, socket)
		.then(result => post({ t: "rpcResult", id: msg.id, ok: true, result }, socket))
		.catch((err: unknown) => {
			post({ t: "rpcResult", id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) }, socket);
		});
}

function scheduleReconnect(): void {
	const delay = reconnectDelay;
	reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
	setTimeout(() => void connect(), delay);
}

/**
 * Dial the relay unless a socket is open or opening. A call while another dial reads the settings joins that dial:
 * on first start the script's own call and `onInstalled` both connect, and each would otherwise open a socket.
 */
function connect(): Promise<void> {
	if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return Promise.resolve();
	dialing ??= dial().finally(() => {
		dialing = null;
	});
	return dialing;
}

async function dial(): Promise<void> {
	const settings = await loadSettings();
	const url = `ws://127.0.0.1:${settings.port}/ext${settings.token ? `?token=${encodeURIComponent(settings.token)}` : ""}`;
	const socket = new WebSocket(url);
	ws = socket;
	socket.onopen = () => {
		reconnectDelay = RECONNECT_MIN_MS;
		void setBadge(true);
		// The hello describes this connection as it opened: send it on this socket only, never on one dialed since, where
		// it would arrive after that socket's own, newer hello.
		void buildHello(socket).then(hello => post(hello, socket));
		clearInterval(pingTimer ?? undefined);
		pingTimer = setInterval(() => post({ t: "ping" }), PING_INTERVAL_MS);
	};
	socket.onmessage = event => {
		if (typeof event.data === "string") handleRelayMessage(socket, event.data);
	};
	socket.onclose = () => {
		if (ws !== socket) return;
		ws = null;
		if (pingTimer !== null) {
			clearInterval(pingTimer);
			pingTimer = null;
		}
		void setBadge(false);
		void restoreGroups();
		scheduleReconnect();
	};
	socket.onerror = () => {
		socket.close();
	};
}

// ---- downloads ----------------------------------------------------------------

/** Pairs the downloads driven tabs' pages report with Chrome's download items. */
const downloads = new DownloadPairing();

chrome.downloads.onCreated.addListener(item => downloads.created(item.id, item.finalUrl));
chrome.downloads.onChanged.addListener(delta => {
	const state = delta.state?.current;
	if (state === "complete" || state === "interrupted") downloads.finished(delta.id, state);
});

// ---- event streaming ---------------------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
	if (source.tabId === undefined) return;
	if (method === "Page.downloadWillBegin" && typeof params?.guid === "string" && typeof params.url === "string") {
		downloads.report(params.guid, params.url);
	}
	post({ t: "cdpEvent", tabId: source.tabId, sessionId: source.sessionId, method, params });
});

chrome.debugger.onDetach.addListener((source, reason) => {
	if (source.tabId === undefined) return;
	const relayInitiated = relayInitiatedDetachTabs.delete(source.tabId);
	post({ t: "detached", tabId: source.tabId, reason, relayInitiated });
});

chrome.tabs.onCreated.addListener(tab => {
	const snap = snapshot(tab);
	if (snap) post({ t: "tabCreated", tab: snap });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
	tabRevision.set(tabId, ++moment);
	const snap = snapshot(tab);
	if (snap) post({ t: "tabUpdated", tab: snap, urlChanged: changeInfo.url !== undefined ? true : undefined });
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
	const activatedAt = ++moment;
	tabRevision.set(tabId, activatedAt);
	// The activation's own window, which the tab may leave before Chrome answers.
	windowActivation.set(windowId, activatedAt);
	void reportActivation(tabId, windowId, activatedAt);
});

/** Report an activation from Chrome's answer about its tab, unless a newer event already shows what it would. */
async function reportActivation(tabId: number, windowId: number, activatedAt: number): Promise<void> {
	try {
		const tab = await chrome.tabs.get(tabId);
		// The report goes out after Chrome answers, which can be after the socket's hello read the tabs and after events
		// newer than that list. A list read after the activation already shows it: the report would only bring back
		// what Chrome read when it answered. Sent before the list is read, it counts toward the hello like any event.
		const readAt = ws ? tabsReadAt.get(ws) : undefined;
		if (readAt !== undefined && readAt > activatedAt) return;
		// The tab changed or closed, or another tab of the window became active, while Chrome answered: the event that
		// said so is newer than this answer's URL, title and selection.
		if (tabRevision.get(tabId) !== activatedAt || windowActivation.get(windowId) !== activatedAt) return;
		const snap = snapshot(tab);
		if (snap) post({ t: "tabUpdated", tab: snap });
	} catch {
		// The tab may have closed before Chrome answered.
	} finally {
		// Any report still waiting in this window is older than this one, so it is stale already.
		if (windowActivation.get(windowId) === activatedAt) windowActivation.delete(windowId);
	}
}

chrome.tabs.onRemoved.addListener(tabId => {
	// A waiting report of the tab then finds no moment of its own, and none comes back: moments only grow.
	tabRevision.delete(tabId);
	post({ t: "tabRemoved", tabId });
});

// ---- lifecycle ----------------------------------------------------------------

chrome.alarms.create("omp-relay-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => {
	if (alarm.name === "omp-relay-keepalive") void connect();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
	// Only the settings the options page saves: this worker's own first write of its instance id is no reason to redial.
	if (areaName !== "local" || !("port" in changes || "token" in changes)) return;
	// Settings changed: once a dial in flight (which may have read the old ones) has opened its socket, drop the
	// connection and re-dial with the new ones.
	void Promise.resolve(dialing)
		.catch(() => {})
		.then(() => {
			ws?.close();
			return connect();
		});
});

chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage());
chrome.runtime.onInstalled.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());

void connect();
