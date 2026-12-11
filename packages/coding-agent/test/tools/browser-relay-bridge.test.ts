import { afterEach, describe, expect, it, jest } from "bun:test";
import { createHash } from "node:crypto";
import { closeRelayTarget } from "@oh-my-pi/pi-coding-agent/tools/browser/orphan-registry";
import { type FrontApp, RelayBridge, type RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import type {
	ExtToRelayMessage,
	RelayRpcRequest,
	RelayToExtMessage,
	TabSnapshot,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import type { CDPSession } from "puppeteer-core";

/** Same derivation as the bridge: target ids embed this per-instance code. */
function instanceCode(instanceId: string): string {
	return createHash("sha256").update(instanceId).digest("base64url").slice(0, 8);
}

const ANON = instanceCode("anon");

/** A relay→extension RPC narrowed to one op, tabIds/title/etc. included. */
type ExtRpc<Op extends RelayRpcRequest["op"]> = { t: "rpc"; id: number } & Extract<RelayRpcRequest, { op: Op }>;

class FakeExtSocket implements RelaySocket {
	readonly messages: RelayToExtMessage[] = [];
	readonly #acked = new Set<number>();
	closed = false;
	throwNextSend?: Error;
	send(text: string): void {
		if (this.throwNextSend) {
			const error = this.throwNextSend;
			this.throwNextSend = undefined;
			throw error;
		}
		this.messages.push(JSON.parse(text) as RelayToExtMessage);
	}
	close(): void {
		this.closed = true;
	}
	rpcs<Op extends RelayRpcRequest["op"]>(op: Op): Array<ExtRpc<Op>> {
		return this.messages.filter((msg): msg is ExtRpc<Op> => msg.t === "rpc" && msg.op === op);
	}
	/** RPC requests of `op` not yet answered through {@link ack}. */
	pending<Op extends RelayRpcRequest["op"]>(op: Op): Array<ExtRpc<Op>> {
		return this.rpcs(op).filter(msg => !this.#acked.has(msg.id));
	}
	markAcked(id: number): void {
		this.#acked.add(id);
	}
}

/** Downstream puppeteer-side socket capturing bridge emissions. */
class FakeCdpSocket implements RelaySocket {
	readonly messages: Array<Record<string, unknown>> = [];
	send(text: string): void {
		this.messages.push(JSON.parse(text) as Record<string, unknown>);
	}
	close(): void {}
	sessionFor(commandId: number): string | undefined {
		const msg = this.messages.find(m => m.id === commandId);
		const result = msg && "result" in msg && msg.result && typeof msg.result === "object" ? msg.result : undefined;
		return result && "sessionId" in result && typeof result.sessionId === "string" ? result.sessionId : undefined;
	}
	/** Session ids the bridge announced through `Target.attachedToTarget`. */
	attachedSessions(): string[] {
		const out: string[] = [];
		for (const msg of this.messages) {
			if (msg.method !== "Target.attachedToTarget") continue;
			const params = msg.params;
			if (params && typeof params === "object" && "sessionId" in params && typeof params.sessionId === "string") {
				out.push(params.sessionId);
			}
		}
		return out;
	}
}

function tab(overrides: Partial<TabSnapshot> & { tabId: number }): TabSnapshot {
	return {
		url: "https://example.com/",
		title: "Example",
		active: false,
		discarded: false,
		windowId: 1,
		pinned: false,
		groupId: -1,
		...overrides,
	};
}

function connect(bridge: RelayBridge, socket: FakeExtSocket, tabs: TabSnapshot[], attachedTabIds: number[] = []): void {
	bridge.extConnected(socket);
	bridge.extMessage(
		socket,
		JSON.stringify({
			t: "hello",
			userAgent: "test",
			browserVersion: "Chrome/151.0.0.0",
			discardedTabsProtocol: 1,
			tabs,
			attachedTabIds,
		}),
	);
}

function connectInstance(
	bridge: RelayBridge,
	socket: FakeExtSocket,
	instanceId: string,
	tabs: TabSnapshot[],
	attachedTabIds: number[] = [],
	browserSession?: string,
): void {
	bridge.extConnected(socket);
	bridge.extMessage(
		socket,
		JSON.stringify({
			t: "hello",
			instanceId,
			browserSession,
			userAgent: "test",
			browserVersion: instanceId === "edge" ? "Edg/151.0.0.0" : "Chrome/151.0.0.0",
			discardedTabsProtocol: 1,
			tabs,
			attachedTabIds,
		}),
	);
}

/** Deliver an instance's connect and identical hello as separate events, draining between them. */
async function connectInstanceEach(
	bridge: RelayBridge,
	socket: FakeExtSocket,
	instanceId: string,
	tabs: TabSnapshot[],
	attachedTabIds: number[] = [],
	browserSession?: string,
): Promise<void> {
	bridge.extConnected(socket);
	await flush();
	bridge.extMessage(
		socket,
		JSON.stringify({
			t: "hello",
			instanceId,
			browserSession,
			userAgent: "test",
			browserVersion: instanceId === "edge" ? "Edg/151.0.0.0" : "Chrome/151.0.0.0",
			discardedTabsProtocol: 1,
			tabs,
			attachedTabIds,
		}),
	);
}

/** Answer every unanswered extension RPC of `op` with `ok: true` and `result`. */
function ack(bridge: RelayBridge, socket: FakeExtSocket, op: RelayRpcRequest["op"], result: unknown = {}): void {
	for (const rpc of socket.pending(op)) {
		socket.markAcked(rpc.id);
		bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: rpc.id, ok: true, result }));
	}
}

/** Fail every unanswered extension RPC of `op` with `ok: false`. */
function nack(bridge: RelayBridge, socket: FakeExtSocket, op: RelayRpcRequest["op"], error = "rpc failed"): void {
	for (const rpc of socket.pending(op)) {
		socket.markAcked(rpc.id);
		bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: rpc.id, ok: false, error }));
	}
}

/** {@link ack} one frame at a time: answer each unanswered extension RPC of `op`, draining after each frame. */
async function ackEach(
	bridge: RelayBridge,
	socket: FakeExtSocket,
	op: RelayRpcRequest["op"],
	result: unknown = {},
): Promise<void> {
	for (const rpc of socket.pending(op)) {
		socket.markAcked(rpc.id);
		bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: rpc.id, ok: true, result }));
		await flush();
	}
}

/** Drain chained extension RPC, auto-attach, and response continuations without timers. */
async function flush(): Promise<void> {
	for (let i = 0; i < 12; i++) await Promise.resolve();
}

let msgSeq = 100;

/** Attach to a tab's page target and return the minted page session id. */
async function attachPage(
	bridge: RelayBridge,
	ext: FakeExtSocket,
	cdp: FakeCdpSocket,
	connId: number,
	tabId: number,
	instanceId = "anon",
): Promise<string> {
	const attachId = ++msgSeq;
	bridge.cdpMessage(
		connId,
		JSON.stringify({
			id: attachId,
			method: "Target.attachToTarget",
			params: { targetId: `PAGE${instanceCode(instanceId)}.${tabId}`, flatten: true },
		}),
	);
	await flush();
	await ackEach(bridge, ext, "attach");
	await flush();
	const sessionId = cdp.sessionFor(attachId);
	if (!sessionId) throw new Error(`attachToTarget for tab ${tabId} did not produce a session`);
	return sessionId;
}

/** The page target id of `tabId` in `instanceId`'s browser. */
function pageId(tabId: number, instanceId = "anon"): string {
	return `PAGE${instanceCode(instanceId)}.${tabId}`;
}

/** Emulate the omp tab worker adopting a tab: connect claiming it (`/cdp?claim=`), then attach to its page. */
async function driveTab(bridge: RelayBridge, ext: FakeExtSocket, cdp: FakeCdpSocket, tabId: number): Promise<number> {
	const connId = bridge.cdpConnected(cdp, pageId(tabId));
	await attachPage(bridge, ext, cdp, connId, tabId);
	return connId;
}

async function answerCapturedRpc(
	bridge: RelayBridge,
	ext: FakeExtSocket,
	rpc: { id: number },
	reply: { ok: boolean; result?: unknown; error?: string },
): Promise<void> {
	ext.markAcked(rpc.id);
	bridge.extMessage(ext, JSON.stringify({ t: "rpcResult", id: rpc.id, ...reply }));
	await flush();
}

async function enableDiscoveryAndAutoAttach(bridge: RelayBridge, connId: number): Promise<number[]> {
	const discoverId = ++msgSeq;
	const autoAttachId = ++msgSeq;
	bridge.cdpMessage(
		connId,
		JSON.stringify({ id: discoverId, method: "Target.setDiscoverTargets", params: { discover: true } }),
	);
	await flush();
	bridge.cdpMessage(
		connId,
		JSON.stringify({
			id: autoAttachId,
			method: "Target.setAutoAttach",
			params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
		}),
	);
	await flush();
	return [discoverId, autoAttachId];
}

function helloWith(tabs: TabSnapshot[], attachedTabIds: number[] = [], browserSession = "run-1"): string {
	return JSON.stringify({
		t: "hello",
		instanceId: "chrome",
		browserSession,
		userAgent: "test",
		browserVersion: "Chrome/151.0.0.0",
		discardedTabsProtocol: 1,
		tabs,
		attachedTabIds,
	});
}

function expectNoRetirementSince(cdp: FakeCdpSocket, start: number): void {
	expect(
		cdp.messages
			.slice(start)
			.filter(message =>
				["OMP.debuggerDetached", "Target.detachedFromTarget", "Target.targetDestroyed"].includes(
					String(message.method),
				),
			),
	).toEqual([]);
}

describe("RelayBridge target discovery", () => {
	it("enumerates current eligible pages without attaching or claiming tabs", () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [
			tab({ tabId: 1 }),
			tab({ tabId: 2, url: "about:blank" }),
			tab({ tabId: 3, url: "chrome://extensions/" }),
		]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(connId, JSON.stringify({ id: 1, method: "Target.getTargets" }));
		const first = cdp.messages.find(message => message.id === 1)?.result as
			| { targetInfos: Array<{ targetId: string; type: string }> }
			| undefined;
		expect(first?.targetInfos.map(info => [info.targetId, info.type]).sort()).toEqual([
			[`PAGE${ANON}.1`, "page"],
			[`PAGE${ANON}.2`, "page"],
		]);
		bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
		bridge.cdpMessage(connId, JSON.stringify({ id: 2, method: "Target.getTargets" }));
		const second = cdp.messages.find(message => message.id === 2)?.result as
			| { targetInfos: Array<{ targetId: string }> }
			| undefined;
		expect(second?.targetInfos.map(info => info.targetId)).toEqual([`PAGE${ANON}.1`]);
		expect(ext.messages.filter(message => message.t === "rpc")).toEqual([]);
	});
});

describe("RelayBridge tab grouping", () => {
	it("groups nothing on hello or tab lifecycle events — only claimed tabs join the omp group", () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const socket = new FakeExtSocket();
		connect(bridge, socket, [tab({ tabId: 1 }), tab({ tabId: 2 }), tab({ tabId: 3, url: "about:blank" })]);
		bridge.extMessage(socket, JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 9 }) }));
		expect(socket.rpcs("group")).toHaveLength(0);
	});

	it("never groups from command traffic: a discovery scan sending page commands to every tab is not driving", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		// pickElectronTarget materializes every discovered page, which makes
		// puppeteer send Page.enable/Page.getFrameTree to all of them.
		for (const tabId of [1, 2]) {
			const sessionId = await attachPage(bridge, ext, cdp, connId, tabId);
			bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Page.enable" }));
			bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Page.getFrameTree" }));
		}
		await flush();
		expect(ext.rpcs("group")).toHaveLength(0);
	});

	it("groups exactly the tab a client claims", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })]);
		const cdp = new FakeCdpSocket();
		await driveTab(bridge, ext, cdp, 1);
		const groups = ext.rpcs("group");
		expect(groups).toHaveLength(1);
		expect(groups[0]!.tabIds).toEqual([1]);
		expect(groups[0]!.title).toBe("omp");
		expect(groups[0]!.color).toBe("cyan");
	});

	it("never groups pinned tabs or tabs in a user group, even when claimed", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 3, pinned: true }), tab({ tabId: 4, groupId: 77 })]);
		await driveTab(bridge, ext, new FakeCdpSocket(), 3);
		await driveTab(bridge, ext, new FakeCdpSocket(), 4);
		expect(ext.rpcs("group")).toHaveLength(0);
	});

	it("does not issue group RPCs when grouping is disabled", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		await driveTab(bridge, ext, cdp, 1);
		expect(ext.rpcs("group")).toHaveLength(0);
	});

	it("closes a tab Target.createTarget made for a client that disconnected before it opened", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, []);
		const connId = bridge.cdpConnected(new FakeCdpSocket());
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.createTarget", params: { url: "https://example.com/" } }),
		);
		bridge.cdpClosed(connId);
		ack(bridge, ext, "createTab", { tab: tab({ tabId: 9 }) });
		await flush();
		expect(ext.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([9]);
	});

	it("auto-claims a tab created through Target.createTarget", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, []);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.createTarget", params: { url: "https://example.com/" } }),
		);
		ack(bridge, ext, "createTab", { tab: tab({ tabId: 9 }) });
		await flush();
		const groups = ext.rpcs("group");
		expect(groups).toHaveLength(1);
		expect(groups[0]!.tabIds).toEqual([9]);
	});

	it("fails Target.createTarget with Chrome's refusal and closes the tab when the new tab cannot be attached", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, []);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach", params: {} }));
		await flush();
		const createId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: createId, method: "Target.createTarget", params: { url: "about:blank" } }),
		);
		ack(bridge, ext, "createTab", { tab: tab({ tabId: 9, url: "about:blank" }) });
		await flush();
		// Chrome 155+ under an ExtensionSettings runtime_blocked_hosts policy refuses every chrome.debugger.attach.
		nack(bridge, ext, "attach", "Host access is restricted by policy.");
		await flush();
		expect(ext.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([9]);
		ack(bridge, ext, "removeTab");
		await flush();
		const reply = cdp.messages.find(m => m.id === createId);
		expect(reply).toMatchObject({
			error: { message: expect.stringContaining("Host access is restricted by policy.") },
		});
	});

	it("creates a Target.createTarget background tab without selecting it", () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, []);
		const connId = bridge.cdpConnected(new FakeCdpSocket());
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: ++msgSeq,
				method: "Target.createTarget",
				params: { url: "https://example.com/", background: true },
			}),
		);
		const [create] = ext.rpcs("createTab");
		expect(create).toMatchObject({ url: "https://example.com/", active: false });
	});

	it.each([
		{ params: { url: "https://example.com/" } },
		{ params: { url: "https://example.com/", background: false } },
	])("leaves createTab selection to Chrome for Target.createTarget $params", ({ params }) => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, []);
		const connId = bridge.cdpConnected(new FakeCdpSocket());
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, method: "Target.createTarget", params }));
		const [create] = ext.rpcs("createTab");
		expect(create).toMatchObject({ url: "https://example.com/" });
		expect(create).not.toHaveProperty("active");
	});

	it("never re-groups a tab the user pulled out of the omp group", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		await driveTab(bridge, ext, cdp, 1);
		ack(bridge, ext, "group", { grouped: { "1": 42 } });
		await flush();
		// Chrome reports the grouping we just made — no opt-out.
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, groupId: 42 }) }));
		// The user drags the tab out of the group.
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, groupId: -1 }) }));
		// A later navigation on the still-claimed tab must not re-group it.
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, groupId: -1, url: "https://example.com/other" }) }),
		);
		expect(ext.rpcs("group")).toHaveLength(1);
	});

	it("ungroups when the claiming client disconnects, even while another connection still holds sessions", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		// Long-lived registry connection: holds a session on the tab, never claims it.
		const registry = new FakeCdpSocket();
		const registryConn = bridge.cdpConnected(registry);
		await attachPage(bridge, ext, registry, registryConn, 1);
		// Worker connection: claims the tab.
		const worker = new FakeCdpSocket();
		const workerConn = await driveTab(bridge, ext, worker, 1);
		ack(bridge, ext, "group", { grouped: { "1": 42 } });
		await flush();
		bridge.cdpClosed(workerConn);
		const ungroups = ext.rpcs("ungroup");
		expect(ungroups).toHaveLength(1);
		expect(ungroups[0]!.tabIds).toEqual([1]);
	});

	it("ungroups a tab whose claiming client closed while its group RPC was in flight", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		// A worker's socket claims the tab as it connects and closes before the group RPC answers.
		const worker = bridge.cdpConnected(new FakeCdpSocket(), pageId(1));
		expect(ext.pending("group").map(rpc => rpc.tabIds)).toEqual([[1]]);
		bridge.cdpClosed(worker);
		expect(ext.rpcs("ungroup")).toHaveLength(0);
		ack(bridge, ext, "group", { grouped: { "1": 42 } });
		await flush();
		expect(ext.rpcs("ungroup").map(rpc => rpc.tabIds)).toEqual([[1]]);
	});

	it("never overlaps group RPCs: a tab claimed mid-flight waits for the pending group", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })]);
		const cdp = new FakeCdpSocket();
		await driveTab(bridge, ext, cdp, 1);
		expect(ext.rpcs("group")).toHaveLength(1);
		// Concurrent group RPCs race Chrome's non-atomic query→create→set-title
		// and mint duplicate "omp" groups; the second request must queue.
		await driveTab(bridge, ext, new FakeCdpSocket(), 2);
		expect(ext.rpcs("group")).toHaveLength(1);
		ack(bridge, ext, "group", { grouped: { "1": 42 } });
		await flush();
		const groups = ext.rpcs("group");
		expect(groups).toHaveLength(2);
		expect(groups[1]!.tabIds).toEqual([2]);
	});

	it("regroups claimed tabs after an extension reconnect instead of treating the dissolve as user opt-out", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		await driveTab(bridge, ext, cdp, 1);
		ack(bridge, ext, "group", { grouped: { "1": 42 } });
		await flush();
		// Relay/extension link drops: the extension dissolves the omp group on
		// disconnect, so the next hello reports groupId -1 for every tab.
		bridge.extClosed(ext);
		const ext2 = new FakeExtSocket();
		connect(bridge, ext2, [tab({ tabId: 1, groupId: -1 })]);
		const groups = ext2.rpcs("group");
		expect(groups).toHaveLength(1);
		expect(groups[0]!.tabIds).toEqual([1]);
	});

	// B9 — Source-derived prediction, not a run: the answer-before-own-update guard passes at 30f6bae0, but the
	// final no-regroup assertion fails with tab 2. bridge.ts:1966-1971 accepts the answer after the opt-out update;
	// :1813-1816 missed that opt-out while grouped was false, so reconnect resets grouped (:630) and groups again (:885).
	// Scripted FakeExtSocket schedule: first answer before its own update, then ordinary concurrency while
	// chrome.tabGroups.update runs (background.ts:158): the user moves the second tab out before the answer.
	// This does not assume Chrome reorders an answer. Predicted at the fix head: both orders preserve the opt-out.
	it("keeps a group answer before its own update but preserves a user opt-out before the answer", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })]);
		await driveTab(bridge, ext, new FakeCdpSocket(), 1);
		// No group update has arrived yet: accepting this answer must keep grouped and ompGroupId.
		ack(bridge, ext, "group", { grouped: { "1": 42 } });
		await flush();
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, groupId: 42 }) }));
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, groupId: -1 }) }));
		bridge.extClosed(ext);
		const next = new FakeExtSocket();
		connect(bridge, next, [tab({ tabId: 1 }), tab({ tabId: 2 })], [1]);
		expect(next.rpcs("group")).toEqual([]);
		// The next tab is moved out while the group RPC still waits for tabGroups.update.
		await driveTab(bridge, next, new FakeCdpSocket(), 2);
		expect(next.pending("group").map(rpc => rpc.tabIds)).toEqual([[2]]);
		bridge.extMessage(next, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 2, groupId: 43 }) }));
		bridge.extMessage(next, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 2, groupId: -1 }) }));
		ack(bridge, next, "group", { grouped: { "2": 43 } });
		await flush();
		// Reconnect before any further update could reveal the missed opt-out.
		bridge.extClosed(next);
		const reconnected = new FakeExtSocket();
		connect(bridge, reconnected, [tab({ tabId: 1 }), tab({ tabId: 2 })], [1, 2]);
		expect(reconnected.rpcs("group").map(rpc => rpc.tabIds)).toEqual([]);
	});
});

describe("RelayBridge child targets", () => {
	async function armAutoAttach(
		bridge: RelayBridge,
		ext: FakeExtSocket,
		connId: number,
		sessionId: string,
		outcome: "ok" | "fail" = "ok",
	): Promise<void> {
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: ++msgSeq,
				sessionId,
				method: "Target.setAutoAttach",
				params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
			}),
		);
		if (outcome === "ok") ack(bridge, ext, "send");
		else nack(bridge, ext, "send", "Target.setAutoAttach failed");
		await flush();
	}

	const ATTACH = {
		method: "Target.attachedToTarget",
		params: { sessionId: "CHILD1", targetInfo: { targetId: "FRAME1", type: "iframe" } },
	};
	const NAVIGATE = { sessionId: "CHILD1", method: "Page.frameNavigated", params: {} };
	const DETACH = { method: "Target.detachedFromTarget", params: { sessionId: "CHILD1" } };

	function emit(bridge: RelayBridge, ext: FakeExtSocket, ...events: object[]): void {
		for (const event of events) bridge.extMessage(ext, JSON.stringify({ t: "cdpEvent", tabId: 1, ...event }));
	}

	function childTraffic(socket: FakeCdpSocket): Array<[unknown, unknown]> {
		return socket.messages
			.filter(
				m => m.sessionId === "CHILD1" || (m.params as { sessionId?: string } | undefined)?.sessionId === "CHILD1",
			)
			.map(m => [m.method, m.sessionId]);
	}

	const lifecycleOn = (sessionId: string): Array<[string, string]> => [
		["Target.attachedToTarget", sessionId],
		["Page.frameNavigated", "CHILD1"],
		["Target.detachedFromTarget", sessionId],
	];

	it("announces a real child target only to the page session that armed auto-attach", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const conn = bridge.cdpConnected(cdp);
		const armed = await attachPage(bridge, ext, cdp, conn, 1);
		await armAutoAttach(bridge, ext, conn, armed);
		await attachPage(bridge, ext, cdp, conn, 1);
		const otherCdp = new FakeCdpSocket();
		await attachPage(bridge, ext, otherCdp, bridge.cdpConnected(otherCdp), 1);

		emit(bridge, ext, ATTACH, NAVIGATE, DETACH);

		expect(childTraffic(cdp)).toEqual(lifecycleOn(armed));
		expect(childTraffic(otherCdp)).toEqual([]);
	});

	it("keeps a child on the first armed session of its connection, even after that session is released", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const conn = bridge.cdpConnected(cdp);
		const first = await attachPage(bridge, ext, cdp, conn, 1);
		await armAutoAttach(bridge, ext, conn, first);
		const second = await attachPage(bridge, ext, cdp, conn, 1);
		await armAutoAttach(bridge, ext, conn, second);

		emit(bridge, ext, ATTACH);
		bridge.cdpMessage(
			conn,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId: first } }),
		);
		await flush();
		emit(bridge, ext, NAVIGATE, DETACH);

		expect(childTraffic(cdp)).toEqual(lifecycleOn(first));
	});

	it("does not report children to a session whose Target.setAutoAttach failed", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		// Another connection already armed the tab, so Chrome will report children.
		const otherCdp = new FakeCdpSocket();
		const other = bridge.cdpConnected(otherCdp);
		const otherSession = await attachPage(bridge, ext, otherCdp, other, 1);
		await armAutoAttach(bridge, ext, other, otherSession);
		const cdp = new FakeCdpSocket();
		const conn = bridge.cdpConnected(cdp);
		const failed = await attachPage(bridge, ext, cdp, conn, 1);
		await armAutoAttach(bridge, ext, conn, failed, "fail");

		emit(bridge, ext, ATTACH, NAVIGATE, DETACH);

		expect(childTraffic(cdp)).toEqual([]);
		expect(childTraffic(otherCdp)).toEqual(lifecycleOn(otherSession));
	});

	const NESTED_ATTACH = {
		sessionId: "CHILD1",
		method: "Target.attachedToTarget",
		params: { sessionId: "CHILD2", targetInfo: { targetId: "FRAME2", type: "iframe" } },
	};

	/** Bridge output from `start` on, as [method or "reply", session, announced child]. */
	function trafficSince(socket: FakeCdpSocket, start: number): Array<[unknown, unknown, unknown]> {
		return socket.messages
			.slice(start)
			.map(m => [m.method ?? "reply", m.sessionId, (m.params as { sessionId?: string } | undefined)?.sessionId]);
	}

	it("tells a connection that arms auto-attach late about the children Chrome already reported", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const firstCdp = new FakeCdpSocket();
		const first = bridge.cdpConnected(firstCdp);
		await armAutoAttach(bridge, ext, first, await attachPage(bridge, ext, firstCdp, first, 1));
		emit(bridge, ext, ATTACH);
		await armAutoAttach(bridge, ext, first, "CHILD1");
		emit(bridge, ext, NESTED_ATTACH);
		const cdp = new FakeCdpSocket();
		const conn = bridge.cdpConnected(cdp);
		const late = await attachPage(bridge, ext, cdp, conn, 1);
		const start = cdp.messages.length;

		await armAutoAttach(bridge, ext, conn, late);
		await armAutoAttach(bridge, ext, conn, "CHILD1");
		emit(bridge, ext, NAVIGATE, DETACH);

		// Each child arrives before the reply to the arm that covers it, as Chrome sends it.
		expect(trafficSince(cdp, start)).toEqual([
			["Target.attachedToTarget", late, "CHILD1"],
			["reply", late, undefined],
			["Target.attachedToTarget", "CHILD1", "CHILD2"],
			["reply", "CHILD1", undefined],
			["Page.frameNavigated", "CHILD1", undefined],
			["Target.detachedFromTarget", late, "CHILD1"],
		]);
	});

	it("does not tell a later connection about children that ended with the debugger attachment", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const firstCdp = new FakeCdpSocket();
		const first = bridge.cdpConnected(firstCdp);
		const firstSession = await attachPage(bridge, ext, firstCdp, first, 1);
		await armAutoAttach(bridge, ext, first, firstSession);
		emit(bridge, ext, ATTACH);
		// Releasing the only session drops the attachment, and Chrome ends its children with it.
		bridge.cdpMessage(
			first,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId: firstSession } }),
		);
		ack(bridge, ext, "detach");
		await flush();
		const cdp = new FakeCdpSocket();
		const conn = bridge.cdpConnected(cdp);
		const late = await attachPage(bridge, ext, cdp, conn, 1);

		await armAutoAttach(bridge, ext, conn, late);

		expect(childTraffic(cdp)).toEqual([]);
	});

	it("detaches children from connections still holding the tab when the extension lost its attachment", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const conn = bridge.cdpConnected(cdp);
		const session = await attachPage(bridge, ext, cdp, conn, 1);
		await armAutoAttach(bridge, ext, conn, session);
		emit(bridge, ext, ATTACH);
		await armAutoAttach(bridge, ext, conn, "CHILD1");
		emit(bridge, ext, NESTED_ATTACH);
		const start = cdp.messages.length;

		// A service-worker restart reconnects without the tab's debugger attachment.
		connect(bridge, new FakeExtSocket(), [tab({ tabId: 1 })]);
		await flush();

		expect(trafficSince(cdp, start).filter(([method]) => method === "Target.detachedFromTarget")).toEqual([
			["Target.detachedFromTarget", "CHILD1", "CHILD2"],
			["Target.detachedFromTarget", session, "CHILD1"],
		]);
	});
});

describe("RelayBridge Runtime sessions", () => {
	it("virtualizes Runtime enable state for each pseudo-session", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);

		const first = new FakeCdpSocket();
		const firstConn = bridge.cdpConnected(first);
		const firstSession = await attachPage(bridge, ext, first, firstConn, 1);
		bridge.cdpMessage(firstConn, JSON.stringify({ id: ++msgSeq, sessionId: firstSession, method: "Runtime.enable" }));
		await flush();
		expect(ext.pending("send").map(rpc => rpc.method)).toEqual(["Runtime.disable"]);
		ack(bridge, ext, "send");
		await flush();
		expect(ext.pending("send").map(rpc => rpc.method)).toEqual(["Runtime.enable"]);

		const context = {
			context: {
				id: 17,
				origin: "https://example.com",
				name: "",
				uniqueId: "context-17",
				auxData: { isDefault: true, type: "default", frameId: "frame-1" },
			},
		};
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Runtime.executionContextCreated", params: context }),
		);
		ack(bridge, ext, "send");
		await flush();

		const second = new FakeCdpSocket();
		const secondConn = bridge.cdpConnected(second);
		const secondSession = await attachPage(bridge, ext, second, secondConn, 1);
		const runtimeSendCount = ext.rpcs("send").length;
		bridge.cdpMessage(
			secondConn,
			JSON.stringify({ id: ++msgSeq, sessionId: secondSession, method: "Runtime.enable" }),
		);
		await flush();
		expect(ext.rpcs("send")).toHaveLength(runtimeSendCount);

		const contexts = second.messages.filter(
			message => message.sessionId === secondSession && message.method === "Runtime.executionContextCreated",
		);
		expect(contexts.map(message => message.params)).toEqual([context]);

		bridge.cdpMessage(
			secondConn,
			JSON.stringify({ id: ++msgSeq, sessionId: secondSession, method: "Runtime.disable" }),
		);
		await flush();
		expect(ext.rpcs("send")).toHaveLength(runtimeSendCount);

		const nextContext = {
			context: { ...context.context, id: 18, uniqueId: "context-18" },
		};
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Runtime.executionContextCreated", params: nextContext }),
		);
		const firstContexts = first.messages.filter(
			message => message.sessionId === firstSession && message.method === "Runtime.executionContextCreated",
		);
		expect(firstContexts.map(message => message.params)).toEqual([context, nextContext]);
		expect(
			second.messages.filter(
				message => message.sessionId === secondSession && message.method === "Runtime.executionContextCreated",
			),
		).toEqual(contexts);
	});

	it("keeps a pipelined Runtime.disable authoritative while root enable completes", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);

		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Runtime.enable" }));
		await flush();

		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Runtime.disable" }));
		ack(bridge, ext, "send");
		await flush();
		expect(ext.pending("send").map(rpc => rpc.method)).toEqual(["Runtime.enable"]);

		const context = { context: { id: 19 } };
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Runtime.executionContextCreated", params: context }),
		);
		ack(bridge, ext, "send");
		await flush();

		expect(
			cdp.messages.filter(
				message => message.sessionId === sessionId && message.method === "Runtime.executionContextCreated",
			),
		).toEqual([]);
	});
	it("refreshes Runtime contexts after the extension reconnects", async () => {
		const bridge = new RelayBridge({});
		const firstExt = new FakeExtSocket();
		connect(bridge, firstExt, [tab({ tabId: 1 })]);

		const first = new FakeCdpSocket();
		const firstConn = bridge.cdpConnected(first);
		const firstSession = await attachPage(bridge, firstExt, first, firstConn, 1);
		bridge.cdpMessage(firstConn, JSON.stringify({ id: ++msgSeq, sessionId: firstSession, method: "Runtime.enable" }));
		await flush();
		ack(bridge, firstExt, "send");
		await flush();
		const staleContext = { context: { id: 17 } };
		bridge.extMessage(
			firstExt,
			JSON.stringify({
				t: "cdpEvent",
				tabId: 1,
				method: "Runtime.executionContextCreated",
				params: staleContext,
			}),
		);
		ack(bridge, firstExt, "send");
		await flush();

		bridge.extClosed(firstExt);
		const nextExt = new FakeExtSocket();
		bridge.extConnected(nextExt);
		bridge.extMessage(
			nextExt,
			JSON.stringify({
				t: "hello",
				userAgent: "test",
				browserVersion: "Chrome/151.0.0.0",
				discardedTabsProtocol: 1,
				tabs: [tab({ tabId: 1 })],
				attachedTabIds: [1],
			}),
		);

		const second = new FakeCdpSocket();
		const secondConn = bridge.cdpConnected(second);
		const secondSession = await attachPage(bridge, nextExt, second, secondConn, 1);
		bridge.cdpMessage(
			secondConn,
			JSON.stringify({ id: ++msgSeq, sessionId: secondSession, method: "Runtime.enable" }),
		);
		await flush();
		expect(nextExt.pending("send").map(rpc => rpc.method)).toEqual(["Runtime.disable"]);
		ack(bridge, nextExt, "send");
		await flush();
		expect(nextExt.pending("send").map(rpc => rpc.method)).toEqual(["Runtime.enable"]);

		const currentContext = { context: { id: 18 } };
		bridge.extMessage(
			nextExt,
			JSON.stringify({
				t: "cdpEvent",
				tabId: 1,
				method: "Runtime.executionContextCreated",
				params: currentContext,
			}),
		);
		ack(bridge, nextExt, "send");
		await flush();

		const contexts = second.messages.filter(
			message => message.sessionId === secondSession && message.method === "Runtime.executionContextCreated",
		);
		expect(contexts.map(message => message.params)).toEqual([currentContext]);
	});
});

describe("RelayBridge command deadlines", () => {
	/** Send one command on a fresh page session and let `ms` pass with Chrome not answering; returns its reply, if any. */
	async function unansweredFor(method: string, params: Record<string, unknown>, ms: number) {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		jest.useFakeTimers();
		try {
			const id = ++msgSeq;
			bridge.cdpMessage(connId, JSON.stringify({ id, sessionId, method, params }));
			await flush();
			jest.advanceTimersByTime(ms);
			await flush();
			return cdp.messages.find(m => m.id === id);
		} finally {
			jest.useRealTimers();
		}
	}

	// omp's clients give up at `BROWSER_PROTOCOL_TIMEOUT_MS` (60 s); the relay waits 5 s past that.
	const clientGivesUpMs = 60_000;
	const pageBoundMs = clientGivesUpMs + 5_000;

	it.each([
		["Runtime.callFunctionOn", { functionDeclaration: "() => new Promise(() => {})", awaitPromise: true }],
		["Runtime.awaitPromise", { promiseObjectId: "1" }],
		["Page.navigate", { url: "https://example.com/slow" }],
	])("keeps waiting on %s, whose answer waits on the page, until omp's own client gave up", async (method, params) => {
		expect(await unansweredFor(method, params, clientGivesUpMs)).toBeUndefined();
		expect(JSON.stringify(await unansweredFor(method, params, pageBoundMs))).toContain(
			`${method} on tab 1: Chrome sent no answer within ${pageBoundMs}ms`,
		);
	});

	it("fails a command Chrome answers at once after 20 s, naming the command and the tab", async () => {
		expect(
			JSON.stringify(await unansweredFor("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, 20_000)),
		).toContain("Input.dispatchMouseEvent on tab 1: Chrome sent no answer within 20000ms");
		// An evaluation that does not wait on its promise is answered at once, so it keeps the 20 s deadline.
		expect(
			JSON.stringify(await unansweredFor("Runtime.evaluate", { expression: "1", awaitPromise: false }, 20_000)),
		).toContain("Runtime.evaluate on tab 1: Chrome sent no answer within 20000ms");
	});
});

describe("RelayBridge attachment release", () => {
	it("keeps a tab Chrome detached on its own adoptable, but bans it after the user cancels the debugging bar", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: {} }));
		await flush();
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		const created = () =>
			cdp.messages.filter(
				m => m.method === "Target.targetCreated" && JSON.stringify(m.params).includes(`"PAGE${ANON}.1"`),
			).length;
		expect(created()).toBe(1);

		// Another extension's frame started loading in the tab: Chrome drops the debugger on its own.
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed" }));
		await flush();
		expect(
			cdp.messages.some(
				m =>
					m.method === "Target.detachedFromTarget" &&
					m.params !== null &&
					typeof m.params === "object" &&
					"sessionId" in m.params &&
					m.params.sessionId === sessionId,
			),
		).toBe(true);
		// Announced again at once and still listed, so an open can adopt the same tab.
		expect(created()).toBe(2);
		expect(bridge.listTargets().map(t => t.id)).toEqual([`PAGE${ANON}.1`]);
		const readopted = await attachPage(bridge, ext, cdp, connId, 1);
		expect(readopted).not.toBe(sessionId);

		// The user pressing Cancel on the debugging bar is a refusal: the tab is hidden until it navigates.
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 1, reason: "canceled_by_user" }));
		await flush();
		expect(created()).toBe(2);
		expect(bridge.listTargets()).toEqual([]);
		const refusedId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: refusedId, method: "Target.attachToTarget", params: { targetId: `PAGE${ANON}.1` } }),
		);
		await flush();
		expect(ext.pending("attach")).toEqual([]);
		expect(cdp.messages.some(m => m.id === refusedId && "error" in m)).toBe(true);
	});

	it("tells the driving session why Chrome detached before failing its command in flight", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		const clickId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: clickId,
				sessionId,
				method: "Input.dispatchMouseEvent",
				params: { type: "mousePressed" },
			}),
		);
		await flush();

		// Chrome answers the command in flight before it reports the detach.
		nack(bridge, ext, "send", "Detached while handling command.");
		await flush();
		expect(cdp.messages.some(m => m.id === clickId)).toBe(false);
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed" }));
		await flush();
		const told = cdp.messages.findIndex(m => m.method === "OMP.debuggerDetached" && m.sessionId === sessionId);
		expect(told).toBeGreaterThanOrEqual(0);
		expect(cdp.messages.findIndex(m => m.id === clickId && "error" in m)).toBeGreaterThan(told);
	});

	it("neither reports nor re-announces the detach of a tab the relay is closing", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: {} }));
		await flush();
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		const created = () =>
			cdp.messages.filter(
				m => m.method === "Target.targetCreated" && JSON.stringify(m.params).includes(`"PAGE${ANON}.1"`),
			).length;
		const closeId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: closeId,
				sessionId,
				method: "Target.closeTarget",
				params: { targetId: `PAGE${ANON}.1` },
			}),
		);
		await flush();
		expect(ext.pending("removeTab").map(r => r.tabId)).toEqual([1]);

		// Chrome reports the debugger detach of the closing tab before its removal.
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed" }));
		await flush();
		expect(cdp.messages.some(m => m.method === "OMP.debuggerDetached")).toBe(false);
		expect(created()).toBe(1);
		ack(bridge, ext, "removeTab");
		bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 1 }));
		await flush();
		expect(cdp.messages.some(m => m.id === closeId && "result" in m)).toBe(true);
		expect(bridge.listTargets()).toEqual([]);
	});

	it("detaches cleanly on explicit last-session release and permits reattachment", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId } }),
		);
		await flush();
		expect(ext.rpcs("detach").map(rpc => rpc.tabId)).toEqual([1]);

		// Mirror Chrome: onDetach reaches the bridge before detach's RPC result.
		// This echo is expected and must not ban/retract the live target.
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed", relayInitiated: true }),
		);
		ack(bridge, ext, "detach");
		await flush();

		const reattachId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: reattachId, method: "Target.attachToTarget", params: { targetId: `PAGE${ANON}.1` } }),
		);
		ack(bridge, ext, "attach");
		await flush();
		expect(cdp.sessionFor(reattachId)).toBeDefined();
		expect(cdp.messages.some(message => message.method === "Target.targetDestroyed")).toBe(false);
	});

	it("serializes immediate reattachment behind the detach RPC and its echo", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId } }),
		);
		await flush();

		const reattachId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: reattachId, method: "Target.attachToTarget", params: { targetId: `PAGE${ANON}.1` } }),
		);
		await flush();
		// Only the initial attach has reached the extension while detach is pending.
		expect(ext.rpcs("attach")).toHaveLength(1);

		bridge.extMessage(
			ext,
			JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed", relayInitiated: true }),
		);
		ack(bridge, ext, "detach");
		await flush();
		expect(ext.rpcs("attach")).toHaveLength(2);
		ack(bridge, ext, "attach");
		await flush();
		expect(cdp.sessionFor(reattachId)).toBeDefined();
	});

	it("reuses an existing debugger attachment for a second connection", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const registry = new FakeCdpSocket();
		await attachPage(bridge, ext, registry, bridge.cdpConnected(registry), 1);
		const worker = new FakeCdpSocket();
		const workerConn = bridge.cdpConnected(worker);
		const attachId = ++msgSeq;
		bridge.cdpMessage(
			workerConn,
			JSON.stringify({ id: attachId, method: "Target.attachToTarget", params: { targetId: `PAGE${ANON}.1` } }),
		);
		await flush();
		// Chrome rejects debugger.attach on an already attached tab; the bridge must not ask again.
		nack(bridge, ext, "attach", "Another debugger is already attached to the tab with id: 1.");
		await flush();
		expect(ext.rpcs("attach")).toHaveLength(1);
		expect(worker.sessionFor(attachId)).toBeDefined();
		expect(bridge.listTargets().map(target => target.id)).toEqual([`PAGE${ANON}.1`]);
	});

	it("keeps the attachment while another connection still holds a session on the tab", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		// Long-lived registry connection: holds a session on the tab throughout.
		const registry = new FakeCdpSocket();
		const registryConn = bridge.cdpConnected(registry);
		await attachPage(bridge, ext, registry, registryConn, 1);
		const worker = new FakeCdpSocket();
		const workerConn = bridge.cdpConnected(worker);
		const sessionId = await attachPage(bridge, ext, worker, workerConn, 1);
		bridge.cdpMessage(
			workerConn,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId } }),
		);
		await flush();
		expect(ext.rpcs("detach")).toHaveLength(0);
	});

	it("detaches once the tab session released alongside the page session leaves no holder", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		// setAutoAttach mints a tab session; attachToTarget adds a page session.
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach" }));
		ack(bridge, ext, "attach");
		await flush();
		const pageSession = await attachPage(bridge, ext, cdp, connId, 1);
		const tabSession = cdp.attachedSessions().find(id => id !== pageSession);
		if (!tabSession) throw new Error("setAutoAttach did not mint a tab session");
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId: pageSession } }),
		);
		await flush();
		// The tab session still holds the attachment.
		expect(ext.rpcs("detach")).toHaveLength(0);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId: tabSession } }),
		);
		await flush();
		expect(ext.rpcs("detach").map(rpc => rpc.tabId)).toEqual([1]);
	});

	it("retracts held sessions when reconnect reattachment fails", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);

		const replacement = new FakeExtSocket();
		connect(bridge, replacement, [tab({ tabId: 1 })]);
		expect(replacement.pending("attach")).toHaveLength(1);
		nack(bridge, replacement, "attach", "debugger unavailable");
		await flush();

		const detached = cdp.messages.find(
			message =>
				message.method === "Target.detachedFromTarget" &&
				message.params !== null &&
				typeof message.params === "object" &&
				"sessionId" in message.params &&
				message.params.sessionId === sessionId,
		);
		expect(detached).toBeDefined();
	});

	it("reconciles a delayed detach after replacement hello still reports the old attachment", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId } }),
		);
		await flush();

		const replacement = new FakeExtSocket();
		connect(bridge, replacement, [tab({ tabId: 1 })], [1]);
		bridge.extMessage(
			replacement,
			JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed", relayInitiated: true }),
		);
		await flush();

		const reattachId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: reattachId, method: "Target.attachToTarget", params: { targetId: `PAGE${ANON}.1` } }),
		);
		await flush();
		expect(replacement.pending("attach")).toHaveLength(1);
		ack(bridge, replacement, "attach");
		await flush();
		expect(cdp.sessionFor(reattachId)).toBeDefined();
	});

	it("does not ban a tab when its in-flight attach is interrupted by extension replacement", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.attachToTarget", params: { targetId: `PAGE${ANON}.1` } }),
		);
		expect(ext.pending("attach")).toHaveLength(1);

		const replacement = new FakeExtSocket();
		connect(bridge, replacement, [tab({ tabId: 1 })]);
		await flush();

		const retryId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: retryId, method: "Target.attachToTarget", params: { targetId: `PAGE${ANON}.1` } }),
		);
		await flush();
		expect(replacement.pending("attach")).toHaveLength(1);
		ack(bridge, replacement, "attach");
		await flush();
		expect(cdp.sessionFor(retryId)).toBeDefined();
	});

	// Predicted: fails at 67016335; passes at the fix head. The relay keeps a lost socket's error apart from Chrome's
	// refusal, so the tab stays attachable, but it answers the caller with the bare "Cannot attach to tab", which says
	// nothing of the lost socket.
	it("tells an attach caller cut off by a lost extension socket that the socket was lost", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const tabs = [tab({ tabId: 1 }), tab({ tabId: 2 })];
		const ext = new FakeExtSocket();
		connect(bridge, ext, tabs);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const attach = (tabId: number): number => {
			const id = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id, method: "Target.attachToTarget", params: { targetId: pageId(tabId) } }),
			);
			return id;
		};
		const errorOf = (id: number): unknown => {
			const reply = cdp.messages.find(message => message.id === id);
			return reply?.error && typeof reply.error === "object" && "message" in reply.error
				? reply.error.message
				: undefined;
		};
		const refusedId = attach(2);
		nack(bridge, ext, "attach", "Cannot access a chrome:// URL");
		const replacedId = attach(1);
		const replacement = new FakeExtSocket();
		connect(bridge, replacement, tabs);
		const closedId = attach(1);
		bridge.extClosed(replacement);
		await flush();

		expect(errorOf(refusedId)).toBe(
			`Cannot attach to tab ${ANON}:2 (https://example.com/): Cannot access a chrome:// URL`,
		);
		expect(errorOf(replacedId)).toBe(
			`Cannot attach to tab ${ANON}:1 (https://example.com/): relay extension socket lost: a new socket replaced it`,
		);
		expect(errorOf(closedId)).toBe(
			`Cannot attach to tab ${ANON}:1 (https://example.com/): relay extension socket lost: it closed`,
		);
		// Chrome's refusal hides its tab; a lost socket leaves its tab to attach at the next hello.
		connect(bridge, new FakeExtSocket(), tabs);
		expect(bridge.listTargets().map(target => target.id)).toEqual([pageId(1)]);
	});

	it("clears an in-flight detach immediately when the extension socket is replaced", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId } }),
		);
		await flush();
		expect(ext.pending("detach")).toHaveLength(1);

		const replacement = new FakeExtSocket();
		connect(bridge, replacement, [tab({ tabId: 1 })]);
		const reattachId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: reattachId, method: "Target.attachToTarget", params: { targetId: `PAGE${ANON}.1` } }),
		);
		await flush();

		// Reattachment reaches the replacement immediately; it does not wait
		// for the old socket's unreachable detach result or its 20s timeout.
		expect(replacement.pending("attach")).toHaveLength(1);
		ack(bridge, replacement, "attach");
		await flush();
		const replacementSession = cdp.sessionFor(reattachId);
		expect(replacementSession).toBeDefined();

		// The old chrome.debugger.detach finishes after replacement attach and
		// sends its callback through the new global extension socket. Correlation
		// must survive the rejected RPC so this cannot retract the new session.
		bridge.extMessage(
			replacement,
			JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed", relayInitiated: true }),
		);
		await flush();
		const replacementDetach = cdp.messages.find(
			message =>
				message.method === "Target.detachedFromTarget" &&
				message.params !== null &&
				typeof message.params === "object" &&
				"sessionId" in message.params &&
				message.params.sessionId === replacementSession,
		);
		expect(replacementDetach).toBeUndefined();

		// A later genuine user cancellation has no relay attribution and must
		// still retract the replacement session.
		bridge.extMessage(replacement, JSON.stringify({ t: "detached", tabId: 1, reason: "canceled_by_user" }));
		await flush();
		const userDetach = cdp.messages.find(
			message =>
				message.method === "Target.detachedFromTarget" &&
				message.params !== null &&
				typeof message.params === "object" &&
				"sessionId" in message.params &&
				message.params.sessionId === replacementSession,
		);
		expect(userDetach).toBeDefined();
	});

	it("still fans root Runtime events out to a session that never enabled the domain", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);

		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		// omp's own patched-puppeteer client pull-acquires contexts and never
		// sends Runtime.enable, yet still waits on executionContextCreated.
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);

		const context = { context: { id: 42, uniqueId: "context-42" } };
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Runtime.executionContextCreated", params: context }),
		);

		const received = cdp.messages.filter(
			message => message.sessionId === sessionId && message.method === "Runtime.executionContextCreated",
		);
		expect(received.map(message => message.params)).toEqual([context]);

		// An explicit disable silences the same session — a later re-emit is dropped.
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Runtime.disable" }));
		await flush();
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Runtime.executionContextCreated", params: context }),
		);
		expect(
			cdp.messages.filter(
				message => message.sessionId === sessionId && message.method === "Runtime.executionContextCreated",
			),
		).toEqual(received);
	});

	it("holds a pipelined duplicate Runtime.enable until the in-flight enable settles", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);

		const enable1 = ++msgSeq;
		bridge.cdpMessage(connId, JSON.stringify({ id: enable1, sessionId, method: "Runtime.enable" }));
		await flush();
		const enable2 = ++msgSeq;
		bridge.cdpMessage(connId, JSON.stringify({ id: enable2, sessionId, method: "Runtime.enable" }));
		await flush();

		// Root disable/enable cycle still pending: neither caller may be acked.
		expect(cdp.messages.filter(message => message.id === enable1 || message.id === enable2)).toEqual([]);

		ack(bridge, ext, "send"); // Runtime.disable leg
		await flush();
		ack(bridge, ext, "send"); // Runtime.enable leg
		await flush();

		expect(cdp.messages.filter(message => message.id === enable1 && "result" in message)).toHaveLength(1);
		expect(cdp.messages.filter(message => message.id === enable2 && "result" in message)).toHaveLength(1);
	});

	it("fails a pipelined duplicate Runtime.enable when the root enable fails", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);

		const enable1 = ++msgSeq;
		bridge.cdpMessage(connId, JSON.stringify({ id: enable1, sessionId, method: "Runtime.enable" }));
		await flush();
		const enable2 = ++msgSeq;
		bridge.cdpMessage(connId, JSON.stringify({ id: enable2, sessionId, method: "Runtime.enable" }));
		await flush();

		// The first leg of the root cycle fails: both callers must observe it.
		nack(bridge, ext, "send");
		await flush();

		expect(cdp.messages.filter(message => message.id === enable1 && "error" in message)).toHaveLength(1);
		expect(cdp.messages.filter(message => message.id === enable2 && "error" in message)).toHaveLength(1);
		expect(
			cdp.messages.filter(message => (message.id === enable1 || message.id === enable2) && "result" in message),
		).toEqual([]);
	});

	it("preserves the latest disable when an older and newer enable both fail", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);

		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Runtime.enable" }));
		await flush();
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Runtime.disable" }));
		const latestEnable = ++msgSeq;
		bridge.cdpMessage(connId, JSON.stringify({ id: latestEnable, sessionId, method: "Runtime.enable" }));
		await flush();

		nack(bridge, ext, "send");
		await flush();
		expect(cdp.messages.filter(message => message.id === latestEnable && "error" in message)).toHaveLength(1);

		const context = { context: { id: 91, uniqueId: "context-91" } };
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Runtime.executionContextCreated", params: context }),
		);
		expect(
			cdp.messages.filter(
				message => message.sessionId === sessionId && message.method === "Runtime.executionContextCreated",
			),
		).toEqual([]);
	});
});

describe("RelayBridge events a socket sends before its hello", () => {
	/** A hello without `tabEventsBeforeSnapshot`, as an extension that predates the count sends it. */
	const uncountedHello = (tabs: TabSnapshot[]) =>
		JSON.stringify({
			t: "hello",
			userAgent: "test",
			browserVersion: "Chrome/151.0.0.0",
			discardedTabsProtocol: 1,
			tabs,
			attachedTabIds: [],
		});

	// Predicted: passes at the fix head. Control: `superseded = 0`, the default of `#applyEarlyEvents` (bridge.ts), made
	// `Number.POSITIVE_INFINITY`, so a hello without the count drops every early tab event: fails. (Removing the default
	// alone changes nothing, since `undefined > 0` is false.)
	it("applies every early tab event, in order, after a hello that does not count them", () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		bridge.extConnected(ext);
		for (const event of [
			{ t: "tabCreated", tab: tab({ tabId: 2, url: "https://example.com/a" }) },
			{ t: "tabUpdated", tab: tab({ tabId: 2, url: "https://example.com/b" }) },
			{ t: "tabRemoved", tabId: 1 },
			{ t: "tabCreated", tab: tab({ tabId: 3 }) },
		]) {
			bridge.extMessage(ext, JSON.stringify(event));
		}
		bridge.extMessage(ext, uncountedHello([tab({ tabId: 1 })]));
		expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([
			[pageId(2), "https://example.com/b"],
			[pageId(3), "https://example.com/"],
		]);
	});

	// Predicted: passes at the fix head. Control: `isEarlyEvent` (bridge.ts) without its `cdpEvent` and `detached` tests,
	// so the relay drops those uncounted, as it did before: the socket stays open, and the row fails.
	it("closes a socket whose early messages, debugger ones counted, pass the bound, and applies none of them", () => {
		const logged: Array<[string, Record<string, unknown> | undefined]> = [];
		const bridge = new RelayBridge({ log: (message, data) => logged.push([message, data]) });
		const ext = new FakeExtSocket();
		bridge.extConnected(ext);
		const send = (message: Record<string, unknown>) => bridge.extMessage(ext, JSON.stringify(message));
		const cdpEvent = { t: "cdpEvent", tabId: 1, method: "Page.frameNavigated", params: {} };
		// The relay keeps 1,000 early messages (`EARLY_EVENTS_MAX`): here a tab event, a detach and debugger events.
		send({ t: "tabCreated", tab: tab({ tabId: 2 }) });
		send({ t: "detached", tabId: 1, reason: "canceled_by_user" });
		for (let sent = 2; sent < 1_000; sent++) send(cdpEvent);
		expect(ext.closed).toBeFalse();
		send(cdpEvent);
		expect(ext.closed).toBeTrue();
		expect(logged).toContainEqual(["closing extension socket", { reason: "1000 events and no hello" }]);
		// A hello the extension sent before it learned of the close applies none of what the socket sent before it.
		// Overflow is terminal for this socket: the late hello must not be adopted.
		bridge.extMessage(ext, uncountedHello([tab({ tabId: 1 })]));
		expect(bridge.listTargets().map(target => target.id)).toEqual([]);
	});

	// B7 — Source-derived prediction, not a run: at 30f6bae0 the not-ready assertion fails. bridge.ts:704 starts
	// another early buffer after overflow, and :646-648 still adopts a late hello. Injected FakeExtSocket frames
	// fill the 1,000-event bound, overflow it, then send more events and a hello before extClosed runs.
	// Predicted at the fix head: the later frames, hello included, are rejected, and only one overflow is logged.
	it("rejects further events and a late hello from a socket closed for early-event overflow", () => {
		const logged: string[] = [];
		const bridge = new RelayBridge({ log: message => logged.push(message) });
		const ext = new FakeExtSocket();
		bridge.extConnected(ext);
		const event = JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Page.frameNavigated", params: {} });
		for (let sent = 0; sent < 1_000; sent++) bridge.extMessage(ext, event);
		expect(ext.closed).toBeFalse();
		bridge.extMessage(ext, event);
		expect(ext.closed).toBeTrue();
		bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 2 }) }));
		// A second full burst must not start another buffer or close the same socket for overflow again.
		for (let sent = 0; sent < 1_000; sent++) bridge.extMessage(ext, event);
		bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 3 }) }));
		bridge.extMessage(
			ext,
			JSON.stringify({
				t: "hello",
				userAgent: "test",
				browserVersion: "Chrome/151.0.0.0",
				discardedTabsProtocol: 1,
				tabs: [tab({ tabId: 1 })],
				attachedTabIds: [],
				tabEventsBeforeSnapshot: 1,
			}),
		);
		expect(bridge.ready).toBeFalse();
		expect(bridge.listTargets()).toEqual([]);
		expect(logged.filter(message => message === "closing extension socket")).toHaveLength(1);
		bridge.extClosed(ext);
		const fresh = new FakeExtSocket();
		connect(bridge, fresh, [tab({ tabId: 4 })]);
		expect(bridge.listTargets().map(target => target.id)).toEqual([pageId(4)]);
	});
});

describe("RelayBridge multiple extension instances", () => {
	it("keeps each browser's tabs listed when two instances connect", () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		const edge = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [
			tab({ tabId: 1, title: "Chrome tab", url: "https://chrome.example/" }),
		]);
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1, title: "Edge tab", url: "https://edge.example/" })]);
		expect(
			bridge
				.listTargets()
				.map(t => [t.title, t.id])
				.sort(),
		).toEqual([
			["Chrome tab", `PAGE${instanceCode("chrome")}.1`],
			["Edge tab", `PAGE${instanceCode("edge")}.1`],
		]);
	});

	it("scopes the hello GC to the reconnecting instance", () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [
			tab({ tabId: 1, title: "Chrome tab", url: "https://chrome.example/" }),
		]);
		const edge = new FakeExtSocket();
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1, title: "Edge tab", url: "https://edge.example/" })]);
		// Edge reconnects without its tab: its own tab goes, Chrome's tab stays.
		bridge.extClosed(edge);
		const edge2 = new FakeExtSocket();
		connectInstance(bridge, edge2, "edge", []);
		expect(bridge.listTargets().map(t => t.title)).toEqual(["Chrome tab"]);
	});

	// SOURCE-DERIVED predictions, not observed: b645a3d4 fails restoration because it permanently records
	// a hello omission for the named browser session. Deployed base 9058ab9d restores the target through both branches.
	for (const recovery of ["tabUpdated", "hello"] as const) {
		it(`restores a live target through ${recovery} after a stale uncounted hello omits it`, () => {
			const bridge = new RelayBridge({});
			const initial = new FakeExtSocket();
			const baseline = tab({ tabId: 1, url: "https://example.com/stable" });
			connectInstance(bridge, initial, "chrome", [baseline], [], "run-1");
			bridge.extMessage(
				initial,
				JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 2, url: "https://example.com/live" }) }),
			);
			expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([
				[pageId(1, "chrome/run-1"), "https://example.com/stable"],
				[pageId(2, "chrome/run-1"), "https://example.com/live"],
			]);

			const reconnected = new FakeExtSocket();
			connectInstance(bridge, reconnected, "chrome", [baseline], [], "run-1");
			// No tabRemoved event occurred: omission must not reject later reports from this browser run.
			const fresh = tab({ tabId: 2, url: "https://example.com/fresh" });
			if (recovery === "tabUpdated") {
				bridge.extMessage(reconnected, JSON.stringify({ t: "tabUpdated", tab: fresh }));
			} else {
				connectInstance(bridge, new FakeExtSocket(), "chrome", [baseline, fresh], [], "run-1");
			}
			expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([
				[pageId(1, "chrome/run-1"), "https://example.com/stable"],
				[pageId(2, "chrome/run-1"), "https://example.com/fresh"],
			]);
		});
	}

	describe("offline discovery and captured attach results", () => {
		function notices(cdp: FakeCdpSocket, method: string): Array<Record<string, unknown>> {
			return cdp.messages.filter(message => message.method === method);
		}

		// B12 — Source prediction at 7e5490dd: :614-639 retains global announcement and D's sessions.
		// With no interrupted attach, :888-901 skips C. First expected failure: C's tab creation count is zero.
		// Existing-client, repeated-hello, other-instance and fresh-connection assertions are isolation guards.
		it("catches up an offline client before attaching without duplicating other clients or instances", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const edge = new FakeExtSocket();
			const current = tab({ tabId: 1, url: "https://chrome.example/current" });
			const other = tab({ tabId: 1, url: "https://edge.example/other" });
			const tabTarget = `TAB${instanceCode("chrome/run-1")}.1`;
			const pageTarget = pageId(1, "chrome/run-1");
			const otherTabTarget = `TAB${instanceCode("edge")}.1`;
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			await connectInstanceEach(bridge, edge, "edge", [other]);
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, dConn);
			await ackEach(bridge, ext, "attach");
			await flush();
			await ackEach(bridge, edge, "attach");
			await flush();
			expect(notices(d, "Target.targetCreated")).toHaveLength(4);
			for (const targetId of [tabTarget, pageTarget, otherTabTarget, pageId(1, "edge")]) {
				expect(targetNotices(d, targetId, "Target.targetCreated")).toHaveLength(1);
			}
			expect(targetNotices(d, tabTarget, "Target.attachedToTarget")).toHaveLength(1);
			expect(targetNotices(d, otherTabTarget, "Target.attachedToTarget")).toHaveLength(1);
			const dCreated = notices(d, "Target.targetCreated");
			const dAttached = notices(d, "Target.attachedToTarget");
			const dSessions = d.attachedSessions();
			expect(ext.pending("attach")).toEqual([]);
			expect(edge.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			await flush();

			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			await flush();
			const commands = await enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			for (const id of commands) {
				expect(c.messages.find(message => message.id === id)).toEqual({ id, result: {} });
			}
			expect(targetNotices(c, tabTarget)).toEqual([]);
			expect(targetNotices(c, pageTarget)).toEqual([]);
			expect(targetNotices(c, otherTabTarget, "Target.attachedToTarget")).toHaveLength(1);
			const otherCreated = targetNotices(c, otherTabTarget, "Target.targetCreated");
			const otherPageCreated = targetNotices(c, pageId(1, "edge"), "Target.targetCreated");
			const otherAttached = targetNotices(c, otherTabTarget, "Target.attachedToTarget");
			expect(otherCreated).toHaveLength(1);
			expect(otherPageCreated).toHaveLength(1);
			const edgeAttaches = edge.rpcs("attach");

			const reconnected = new FakeExtSocket();
			await connectInstanceEach(bridge, reconnected, "chrome", [current], [], "run-1");
			await flush();
			await ackEach(bridge, reconnected, "attach");
			await flush();
			expect(
				bridge
					.listTargets()
					.map(target => [target.id, target.url])
					.sort(),
			).toEqual(
				[
					[pageTarget, current.url],
					[pageId(1, "edge"), other.url],
				].sort(),
			);
			const tabCreated = targetNotices(c, tabTarget, "Target.targetCreated");
			const pageCreated = targetNotices(c, pageTarget, "Target.targetCreated");
			const attached = targetNotices(c, tabTarget, "Target.attachedToTarget");
			expect(tabCreated).toHaveLength(1);
			expect(pageCreated).toHaveLength(1);
			expect(attached).toHaveLength(1);
			expect(tabCreated[0]).toMatchObject({ params: { targetInfo: { targetId: tabTarget, type: "tab" } } });
			expect(pageCreated[0]).toMatchObject({ params: { targetInfo: { targetId: pageTarget, type: "page" } } });
			expect(c.messages.indexOf(tabCreated[0]!)).toBeLessThan(c.messages.indexOf(attached[0]!));
			expect(c.messages.indexOf(pageCreated[0]!)).toBeLessThan(c.messages.indexOf(attached[0]!));
			expect(notices(d, "Target.targetCreated")).toEqual(dCreated);
			expect(notices(d, "Target.attachedToTarget")).toEqual(dAttached);
			expect(d.attachedSessions()).toEqual(dSessions);

			const cSessions = c.attachedSessions();
			bridge.extMessage(reconnected, helloWith([current], [1]));
			await flush();
			expect(targetNotices(c, tabTarget, "Target.targetCreated")).toEqual(tabCreated);
			expect(targetNotices(c, pageTarget, "Target.targetCreated")).toEqual(pageCreated);
			expect(targetNotices(c, tabTarget, "Target.attachedToTarget")).toEqual(attached);
			expect(c.attachedSessions()).toEqual(cSessions);
			expect(targetNotices(c, otherTabTarget, "Target.targetCreated")).toEqual(otherCreated);
			expect(targetNotices(c, pageId(1, "edge"), "Target.targetCreated")).toEqual(otherPageCreated);
			expect(targetNotices(c, otherTabTarget, "Target.attachedToTarget")).toEqual(otherAttached);
			expect(edge.rpcs("attach")).toEqual(edgeAttaches);

			const departedMessages = [...c.messages];
			bridge.cdpClosed(cConn);
			await flush();
			const f = new FakeCdpSocket();
			const fConn = bridge.cdpConnected(f);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, fConn);
			await flush();
			expect(targetNotices(f, tabTarget, "Target.targetCreated")).toHaveLength(1);
			expect(targetNotices(f, pageTarget, "Target.targetCreated")).toHaveLength(1);
			expect(targetNotices(f, tabTarget, "Target.attachedToTarget")).toHaveLength(1);
			bridge.extMessage(reconnected, helloWith([current], [1]));
			await flush();
			expect(targetNotices(f, tabTarget, "Target.targetCreated")).toHaveLength(1);
			expect(targetNotices(f, pageTarget, "Target.targetCreated")).toHaveLength(1);
			expect(targetNotices(f, tabTarget, "Target.attachedToTarget")).toHaveLength(1);
			expect(c.messages).toEqual(departedMessages);
			expect(notices(d, "Target.targetCreated")).toEqual(dCreated);
			expect(notices(d, "Target.attachedToTarget")).toEqual(dAttached);
			expect(d.attachedSessions()).toEqual(dSessions);
			expect(notices(d, "Target.detachedFromTarget")).toEqual([]);
			expect(edge.rpcs("attach")).toEqual(edgeAttaches);
			expect(bridge.listTargets().map(target => target.id)).toContain(pageId(1, "edge"));
			expect(reconnected.rpcs("detach")).toEqual([]);
		});

		// B12 — Source prediction at 7e5490dd: :888-901 first fails C's catch-up creation precondition.
		// After catch-up, cancellation/restoration is an informed-client lifecycle guard (:1775-1815,
		// :1840,2049-2052), not separate failing-control evidence. Navigation, not explicit removal,
		// permits the new creation pair for the same id in the same named browser run.
		it("retracts and recreates both clients' targets after offline catch-up and navigation", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 1 });
			const tabTarget = `TAB${instanceCode("chrome/run-1")}.1`;
			const pageTarget = pageId(1, "chrome/run-1");
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, dConn);
			await ackEach(bridge, ext, "attach");
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			const dSessions = d.attachedSessions();
			bridge.extClosed(ext);
			await flush();
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			expect(notices(c, "Target.targetCreated")).toEqual([]);
			expect(notices(c, "Target.attachedToTarget")).toEqual([]);
			const reconnected = new FakeExtSocket();
			await connectInstanceEach(bridge, reconnected, "chrome", [current], [1], "run-1");
			await flush();
			for (const client of [d, c]) {
				expect(notices(client, "Target.targetCreated")).toHaveLength(2);
				expect(targetNotices(client, tabTarget, "Target.attachedToTarget")).toHaveLength(1);
			}
			expect(d.attachedSessions()).toEqual(dSessions);
			bridge.extMessage(reconnected, JSON.stringify({ t: "detached", tabId: 1, reason: "canceled_by_user" }));
			await flush();
			expect(bridge.listTargets()).toEqual([]);
			const restored = tab({ tabId: 1, url: "https://example.com/restored" });
			bridge.extMessage(reconnected, JSON.stringify({ t: "tabUpdated", tab: restored }));
			await flush();
			await ackEach(bridge, reconnected, "attach");
			await flush();
			for (const client of [d, c]) {
				expect(notices(client, "Target.targetDestroyed")).toEqual([
					{ method: "Target.targetDestroyed", params: { targetId: pageTarget } },
					{ method: "Target.targetDestroyed", params: { targetId: tabTarget } },
				]);
				for (const targetId of [tabTarget, pageTarget]) {
					const created = targetNotices(client, targetId, "Target.targetCreated");
					const destroyed = targetNotices(client, targetId, "Target.targetDestroyed");
					expect(created).toHaveLength(2);
					expect(created[1]).toMatchObject({ params: { targetInfo: { targetId, url: restored.url } } });
					expect(client.messages.indexOf(destroyed[0]!)).toBeLessThan(client.messages.indexOf(created[1]!));
				}
				expect(targetNotices(client, tabTarget, "Target.attachedToTarget")).toHaveLength(2);
			}
			expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([[pageTarget, restored.url]]);
		});

		// B12 — Source prediction at 7e5490dd: browser-run retirement (:780-790) precedes catch-up,
		// but :2049-2052 sends destruction to every discovering client. First expected failure:
		// never-informed C receives an old-key destruction. D's destruction is legitimate, not a failure.
		it("retires an old browser run only for clients told of its targets before catch-up", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const old = tab({ tabId: 1, url: "https://example.com/old-run" });
			const oldTab = `TAB${instanceCode("chrome/run-1")}.1`;
			const oldPage = pageId(1, "chrome/run-1");
			await connectInstanceEach(bridge, ext, "chrome", [old], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, dConn);
			await ackEach(bridge, ext, "attach");
			await flush();
			expect(targetNotices(d, oldTab, "Target.attachedToTarget")).toHaveLength(1);
			expect(ext.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			await flush();
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			await flush();
			const commands = await enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			for (const id of commands) expect(c.messages.find(message => message.id === id)).toEqual({ id, result: {} });
			expect(notices(c, "Target.targetCreated")).toEqual([]);
			expect(notices(c, "Target.attachedToTarget")).toEqual([]);

			const reconnected = new FakeExtSocket();
			const fresh = tab({ tabId: 1, url: "https://example.com/new-run" });
			await connectInstanceEach(bridge, reconnected, "chrome", [fresh], [], "run-2");
			await flush();
			await ackEach(bridge, reconnected, "attach");
			await flush();
			expect(notices(d, "Target.targetDestroyed")).toEqual([
				{ method: "Target.targetDestroyed", params: { targetId: oldPage } },
				{ method: "Target.targetDestroyed", params: { targetId: oldTab } },
			]);
			expect(targetNotices(c, oldTab)).toEqual([]);
			expect(targetNotices(c, oldPage)).toEqual([]);
			const freshTab = `TAB${instanceCode("chrome/run-2")}.1`;
			const freshPage = pageId(1, "chrome/run-2");
			expect(freshTab).not.toBe(oldTab);
			expect(freshPage).not.toBe(oldPage);
			for (const client of [d, c]) {
				expect(targetNotices(client, freshTab, "Target.targetCreated")).toHaveLength(1);
				expect(targetNotices(client, freshPage, "Target.targetCreated")).toHaveLength(1);
				expect(targetNotices(client, freshTab, "Target.attachedToTarget")).toHaveLength(1);
			}
			expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([[freshPage, fresh.url]]);
		});

		// B12 — Source prediction at 7e5490dd: replay at :843 reaches the global-only change fan-out
		// at :1874-1879. First expected failure: C receives targetInfoChanged before any creation.
		// D must still receive both changes; catch-up must use the replayed URL and title, not the snapshot.
		it("delivers replayed changes to informed clients and creates surviving targets with final metadata", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const snapshot = tab({ tabId: 1 });
			const final = tab({ tabId: 1, url: "https://example.com/final", title: "Final metadata" });
			const tabTarget = `TAB${instanceCode("chrome/run-1")}.1`;
			const pageTarget = pageId(1, "chrome/run-1");
			await connectInstanceEach(bridge, ext, "chrome", [snapshot], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, dConn);
			await ackEach(bridge, ext, "attach");
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			await flush();
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			expect(notices(c, "Target.targetCreated")).toEqual([]);
			const reconnected = new FakeExtSocket();
			bridge.extConnected(reconnected);
			await flush();
			bridge.extMessage(reconnected, JSON.stringify({ t: "tabUpdated", tab: final }));
			await flush();
			// Uncounted hello: this update must replay after the older snapshot.
			bridge.extMessage(reconnected, helloWith([snapshot], [1]));
			await flush();
			await ackEach(bridge, reconnected, "attach");
			await flush();
			for (const targetId of [tabTarget, pageTarget]) {
				expect(targetNotices(d, targetId, "Target.targetInfoChanged")).toMatchObject([
					{ params: { targetInfo: { targetId, url: final.url, title: final.title } } },
				]);
			}
			expect(notices(d, "Target.targetInfoChanged")).toHaveLength(2);
			expect(notices(c, "Target.targetInfoChanged")).toEqual([]);
			for (const targetId of [tabTarget, pageTarget]) {
				const created = targetNotices(c, targetId, "Target.targetCreated");
				expect(created).toHaveLength(1);
				expect(created).toMatchObject([
					{ params: { targetInfo: { targetId, url: final.url, title: final.title } } },
				]);
			}
			expect(targetNotices(c, tabTarget, "Target.attachedToTarget")).toHaveLength(1);
			expect(bridge.listTargets().map(target => [target.id, target.url, target.title])).toEqual([
				[pageTarget, final.url, final.title],
			]);
		});

		// B12 — Delivery guard predicted to pass at 7e5490dd: :730-743,843 replay the debugger event
		// before tabRemoved retires D's sessions. First expected failure: :2049-2052 tells never-informed C
		// that this removed target was destroyed. An uncounted hello must not skip the buffered removal.
		it("delivers a buffered debugger event before removal without notifying an uninformed client", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 1 });
			const tabTarget = `TAB${instanceCode("chrome/run-1")}.1`;
			const pageTarget = pageId(1, "chrome/run-1");
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, dConn);
			await ackEach(bridge, ext, "attach");
			await flush();
			const pageSession = await attachPage(bridge, ext, d, dConn, 1, "chrome/run-1");
			expect(ext.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			await flush();
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			const reconnected = new FakeExtSocket();
			bridge.extConnected(reconnected);
			await flush();
			const params = { frame: { id: "last-frame", url: "https://example.com/before-removal" } };
			bridge.extMessage(
				reconnected,
				JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Page.frameNavigated", params }),
			);
			await flush();
			bridge.extMessage(reconnected, JSON.stringify({ t: "tabRemoved", tabId: 1 }));
			await flush();
			bridge.extMessage(reconnected, helloWith([current], [1]));
			await flush();
			const delivered = notices(d, "Page.frameNavigated");
			expect(delivered).toEqual([{ method: "Page.frameNavigated", params, sessionId: pageSession }]);
			const retired = [...notices(d, "Target.detachedFromTarget"), ...notices(d, "Target.targetDestroyed")];
			expect(notices(d, "Target.detachedFromTarget")).toHaveLength(2);
			expect(notices(d, "Target.targetDestroyed")).toHaveLength(2);
			for (const message of retired) {
				expect(d.messages.indexOf(delivered[0]!)).toBeLessThan(d.messages.indexOf(message));
			}
			expect(bridge.listTargets()).toEqual([]);
			expect(targetNotices(c, tabTarget)).toEqual([]);
			expect(targetNotices(c, pageTarget)).toEqual([]);
			expect(reconnected.rpcs("attach")).toEqual([]);
		});

		// B12 — Exclusion guards derive from :891,2279-2284 and should pass at 7e5490dd.
		// Reconnect occurs after C enables discovery, so the new pass, not initial discovery, must filter.
		// First expected control failure is the final eligible-target creation assertion (:888-901).
		it("filters refused, discarded, restricted-URL and incompatible targets during offline-client catch-up", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const snapshots = [
				tab({ tabId: 1 }),
				tab({ tabId: 2, url: "https://example.com/refused" }),
				tab({ tabId: 3, discarded: true }),
				tab({ tabId: 4, url: "chrome://extensions/" }),
			];
			await connectInstanceEach(bridge, ext, "chrome", snapshots, [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, dConn);
			await ackEach(bridge, ext, "attach");
			await flush();
			bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "canceled_by_user" }));
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			await flush();
			const incompatible = new FakeExtSocket();
			bridge.extConnected(incompatible);
			await flush();
			const incompatibleHello = JSON.stringify({
				t: "hello",
				instanceId: "unsupported",
				userAgent: "test",
				browserVersion: "Chrome/150.0.0.0",
				discardedTabsProtocol: 0,
				tabs: [tab({ tabId: 5 })],
				attachedTabIds: [],
			});
			bridge.extMessage(incompatible, incompatibleHello);
			await flush();
			bridge.extClosed(incompatible);
			await flush();
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			await flush();
			const commands = await enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			for (const id of commands) expect(c.messages.find(message => message.id === id)).toEqual({ id, result: {} });
			expect(notices(c, "Target.targetCreated")).toEqual([]);
			expect(notices(c, "Target.attachedToTarget")).toEqual([]);
			const reconnected = new FakeExtSocket();
			await connectInstanceEach(bridge, reconnected, "chrome", snapshots, [], "run-1");
			await flush();
			await ackEach(bridge, reconnected, "attach");
			await flush();
			const unsupportedReconnect = new FakeExtSocket();
			bridge.extConnected(unsupportedReconnect);
			await flush();
			bridge.extMessage(unsupportedReconnect, incompatibleHello);
			await flush();
			for (const tabId of [2, 3, 4]) {
				expect(targetNotices(c, `TAB${instanceCode("chrome/run-1")}.${tabId}`)).toEqual([]);
				expect(targetNotices(c, pageId(tabId, "chrome/run-1"))).toEqual([]);
			}
			expect(targetNotices(c, `TAB${instanceCode("unsupported")}.5`)).toEqual([]);
			expect(targetNotices(c, pageId(5, "unsupported"))).toEqual([]);
			expect(reconnected.rpcs("attach").some(rpc => rpc.tabId !== 1)).toBeFalse();
			expect(unsupportedReconnect.rpcs("attach")).toEqual([]);
			expect(notices(c, "Target.targetCreated")).toHaveLength(2);
			expect(targetNotices(c, `TAB${instanceCode("chrome/run-1")}.1`, "Target.attachedToTarget")).toHaveLength(1);
		});

		async function completeReplacementBeforeOldAttach(
			bridge: RelayBridge,
			ext: FakeExtSocket,
			cdp: FakeCdpSocket,
			connId: number,
			oldAttach: ExtRpc<"attach">,
			replacement: TabSnapshot,
			oldSucceeds: boolean,
		): Promise<void> {
			const tabTarget = `TAB${instanceCode("chrome/run-1")}.2`;
			const pageTarget = pageId(2, "chrome/run-1");
			const replacements = ext.pending("attach").filter(rpc => rpc.tabId === 2 && rpc.id !== oldAttach.id);
			expect(replacements).toHaveLength(1);
			const replacementAttach = replacements[0]!;
			expect(ext.pending("attach").some(rpc => rpc.id === oldAttach.id)).toBeTrue();
			ext.markAcked(replacementAttach.id);
			bridge.extMessage(ext, JSON.stringify({ t: "rpcResult", id: replacementAttach.id, ok: true, result: {} }));
			await flush();
			const attached = targetNotices(cdp, tabTarget, "Target.attachedToTarget");
			expect(attached).toHaveLength(1);
			expect(attached[0]).toMatchObject({ params: { targetInfo: { targetId: tabTarget, url: replacement.url } } });
			const attachedParams = attached[0]!.params;
			if (
				!attachedParams ||
				typeof attachedParams !== "object" ||
				!("sessionId" in attachedParams) ||
				typeof attachedParams.sessionId !== "string"
			) {
				throw new Error("replacement tab attachment produced no session");
			}
			const tabSession = attachedParams.sessionId;

			// attachPage acknowledges all pending attaches, including A. Send this page attach explicitly
			// instead: B has already succeeded, so the public command needs no further extension attach.
			const pageAttachId = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id: pageAttachId,
					method: "Target.attachToTarget",
					params: { targetId: pageTarget, flatten: true },
				}),
			);
			await flush();
			const pageSession = cdp.sessionFor(pageAttachId);
			if (!pageSession) throw new Error("replacement page attach produced no session");
			const pageAttached = targetNotices(cdp, pageTarget, "Target.attachedToTarget");
			expect(pageAttached).toHaveLength(1);
			expect(
				ext
					.pending("attach")
					.filter(rpc => rpc.tabId === 2)
					.map(rpc => rpc.id),
			).toEqual([oldAttach.id]);
			expect(
				bridge
					.listTargets()
					.filter(target => target.id === pageTarget)
					.map(target => target.url),
			).toEqual([replacement.url]);
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			const settledAt = cdp.messages.length;

			ext.markAcked(oldAttach.id);
			bridge.extMessage(
				ext,
				JSON.stringify({
					t: "rpcResult",
					id: oldAttach.id,
					ok: oldSucceeds,
					...(oldSucceeds ? { result: {} } : { error: "original attach failed" }),
				}),
			);
			await flush();
			expect(
				cdp.messages
					.slice(settledAt)
					.filter(
						message =>
							message.method === "Target.detachedFromTarget" || message.method === "Target.targetDestroyed",
					),
			).toEqual([]);
			expect(
				bridge
					.listTargets()
					.filter(target => target.id === pageTarget)
					.map(target => target.url),
			).toEqual([replacement.url]);
			expect(targetNotices(cdp, tabTarget, "Target.attachedToTarget")).toEqual(attached);
			expect(targetNotices(cdp, pageTarget, "Target.attachedToTarget")).toEqual(pageAttached);
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			expect(ext.pending("attach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			expect(ext.closed).toBeFalse();

			const tabCommandId = ++msgSeq;
			const pageCommandId = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: tabCommandId, sessionId: tabSession, method: "Runtime.runIfWaitingForDebugger" }),
			);
			await flush();
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: pageCommandId, sessionId: pageSession, method: "Page.enable" }),
			);
			await flush();
			expect(ext.pending("send")).toMatchObject([{ tabId: 2, method: "Page.enable" }]);
			expect(ext.pending("send")).toHaveLength(1);
			await ackEach(bridge, ext, "send");
			await flush();
			expect(cdp.messages.find(message => message.id === tabCommandId)).toEqual({
				id: tabCommandId,
				sessionId: tabSession,
				result: {},
			});
			expect(cdp.messages.find(message => message.id === pageCommandId)).toEqual({
				id: pageCommandId,
				sessionId: pageSession,
				result: {},
			});
			expect(
				ext
					.rpcs("attach")
					.filter(rpc => rpc.tabId === 2)
					.map(rpc => rpc.id),
			).toEqual([oldAttach.id, replacementAttach.id]);
		}

		for (const recovery of ["tabUpdated", "hello"] as const) {
			// B13 — Injected schedule, source prediction at 7e5490dd: live creation starts helper A
			// (:1864-1903); same-socket omission preserves its RPC (:766-779,823-879).
			// Answer replacement B, then A successfully. First expected failure is the no-retirement
			// assertion: :1910-1913 retracts replacement sessions by key (:2031-2047) and detaches it.
			it(`preserves replacement sessions when a live-tab attach succeeds after ${recovery} recovery`, async () => {
				const bridge = new RelayBridge({});
				const ext = new FakeExtSocket();
				const baseline = tab({ tabId: 1, url: "https://example.com/stable" });
				await connectInstanceEach(bridge, ext, "chrome", [baseline], [], "run-1");
				await flush();
				const cdp = new FakeCdpSocket();
				const connId = bridge.cdpConnected(cdp);
				await flush();
				const commands = await enableDiscoveryAndAutoAttach(bridge, connId);
				await ackEach(bridge, ext, "attach");
				await flush();
				expect(ext.pending("attach")).toEqual([]);
				for (const id of commands)
					expect(cdp.messages.find(message => message.id === id)).toEqual({ id, result: {} });
				expect(cdp.attachedSessions()).toHaveLength(1);

				bridge.extMessage(
					ext,
					JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 2, url: "https://example.com/live" }) }),
				);
				await flush();
				const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
				if (!oldAttach) throw new Error("live tab creation started no attach");
				// Same adopted socket and browser run, no explicit removal and no answer for A.
				bridge.extMessage(ext, helloWith([baseline], [1]));
				await flush();
				expect(bridge.listTargets().map(target => target.id)).toEqual([pageId(1, "chrome/run-1")]);
				const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
				if (recovery === "tabUpdated") {
					bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
				} else {
					bridge.extMessage(ext, helloWith([baseline, replacement], [1]));
				}
				await flush();
				await completeReplacementBeforeOldAttach(bridge, ext, cdp, connId, oldAttach, replacement, true);
			});
		}

		// B13 — Source prediction at 7e5490dd: INITIAL setAutoAttach captures old tab objects
		// (:1497-1498). After same-socket omission and fresh-update recovery, B succeeds before A fails.
		// First expected failure is no retirement after A: :1499-1503 retracts and detaches by the shared
		// key even though B's tab/page sessions are current. A guard only at :1903 cannot protect this loop.
		it("preserves replacement sessions when the initial auto-attach command's old attach fails", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1, url: "https://example.com/stable" });
			await connectInstanceEach(bridge, ext, "chrome", [baseline, tab({ tabId: 2 })], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			await flush();
			const commands = await enableDiscoveryAndAutoAttach(bridge, connId);
			const firstAttach = ext.pending("attach").find(rpc => rpc.tabId === 1);
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!firstAttach || !oldAttach) throw new Error("initial auto-attach did not request both tabs");
			ext.markAcked(firstAttach.id);
			bridge.extMessage(ext, JSON.stringify({ t: "rpcResult", id: firstAttach.id, ok: true, result: {} }));
			await flush();
			expect(ext.pending("attach").map(rpc => rpc.id)).toEqual([oldAttach.id]);
			expect(cdp.messages.find(message => message.id === commands[1])).toBeUndefined();
			bridge.extMessage(ext, helloWith([baseline], [1]));
			await flush();
			expect(bridge.listTargets().map(target => target.id)).toEqual([pageId(1, "chrome/run-1")]);
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			await completeReplacementBeforeOldAttach(bridge, ext, cdp, connId, oldAttach, replacement, false);
			for (const id of commands) expect(cdp.messages.find(message => message.id === id)).toEqual({ id, result: {} });
		});

		function requestPageSession(bridge: RelayBridge, connId: number): number {
			const id = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id,
					method: "Target.attachToTarget",
					params: { targetId: pageId(2, "chrome/run-1"), flatten: true },
				}),
			);
			return id;
		}

		async function attachReplacementPageBeforeOldResult(
			bridge: RelayBridge,
			ext: FakeExtSocket,
			cdp: FakeCdpSocket,
			connId: number,
			oldAttach?: ExtRpc<"attach">,
		): Promise<{ attach: ExtRpc<"attach">; sessionId: string }> {
			const id = requestPageSession(bridge, connId);
			await flush();
			const replacements = ext.pending("attach").filter(rpc => rpc.tabId === 2 && rpc.id !== oldAttach?.id);
			expect(replacements).toHaveLength(1);
			const attach = replacements[0]!;
			await answerCapturedRpc(bridge, ext, attach, { ok: true, result: {} });
			const sessionId = cdp.sessionFor(id);
			if (!sessionId) throw new Error("replacement attach produced no page session");
			return { attach, sessionId };
		}

		// B13 — Injected-wire prediction at 7e5490dd: a listed tab losing probe attachment starts
		// the hello reattach at bridge.ts:867-876. After replacement B succeeds, old A's failure
		// calls :869 by key and retires B's sessions via :1776,1814. First expected failure:
		// the no-retirement assertion, not a claim that the extension naturally sends these hellos.
		it("preserves replacement sessions when an old hello reattach fails", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			const original = tab({ tabId: 2, url: "https://example.com/original" });
			await connectInstanceEach(bridge, ext, "chrome", [baseline, original], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, connId);
			for (const rpc of ext.pending("attach")) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			await attachPage(bridge, ext, cdp, connId, 2, "chrome/run-1");
			expect(ext.pending("attach")).toEqual([]);
			bridge.extMessage(ext, helloWith([baseline, original], [1]));
			await flush();
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!oldAttach) throw new Error("hello did not start the session holder's reattach");
			bridge.extMessage(ext, helloWith([baseline], [1]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const b = await attachReplacementPageBeforeOldResult(bridge, ext, cdp, connId, oldAttach);
			const sessions = cdp.attachedSessions();
			const settledAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, oldAttach, { ok: false, error: "original reattach failed" });
			// Drain any erroneous retry by id so a failing control leaves no held RPC timer.
			for (const rpc of ext.pending("attach").filter(rpc => rpc.tabId === 2)) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: false, error: "unexpected reattach" });
			}
			expectNoRetirementSince(cdp, settledAt);
			expect(cdp.attachedSessions()).toEqual(sessions);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({
					id: pageId(2, "chrome/run-1"),
					url: replacement.url,
				}),
			);
			expect(
				ext
					.rpcs("attach")
					.filter(rpc => rpc.tabId === 2)
					.map(rpc => rpc.id),
			).toEqual([ext.rpcs("attach").find(rpc => rpc.tabId === 2)!.id, oldAttach.id, b.attach.id]);
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			await expectPageUsable(bridge, ext, cdp, connId, b.sessionId);
		});

		// B13 — Injected-wire prediction at 7e5490dd: initial setAutoAttach captures old tab 2 at
		// bridge.ts:1497. Its attach A succeeds after omission/restoration but before replacement B.
		// :1506 mints this client's tab session from the obsolete object, so :2206 suppresses B's.
		// First expected failure: the client's only tab-2 attachment carries the obsolete URL.
		it("does not mint an initial auto-attach session from an obsolete tab whose attach succeeds first", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			const original = tab({ tabId: 2, url: "https://example.com/original" });
			await connectInstanceEach(bridge, ext, "chrome", [baseline, original], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			await flush();
			const commands = await enableDiscoveryAndAutoAttach(bridge, connId);
			const firstAttach = ext.pending("attach").find(rpc => rpc.tabId === 1);
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!firstAttach || !oldAttach) throw new Error("initial auto-attach did not request both tabs");
			await answerCapturedRpc(bridge, ext, firstAttach, { ok: true, result: {} });
			bridge.extMessage(ext, helloWith([baseline], [1]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const replacementAttach = ext.pending("attach").find(rpc => rpc.tabId === 2 && rpc.id !== oldAttach.id);
			if (!replacementAttach) throw new Error("restored tab started no auto-attach");
			expect(cdp.messages.some(message => message.id === commands[1])).toBeFalse();
			const settledAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, oldAttach, { ok: true, result: {} });
			await answerCapturedRpc(bridge, ext, replacementAttach, { ok: true, result: {} });
			const tabTarget = `TAB${instanceCode("chrome/run-1")}.2`;
			const attached = targetNotices(cdp, tabTarget, "Target.attachedToTarget");
			expect(attached).toHaveLength(1);
			expect(attached[0]).toMatchObject({ params: { targetInfo: { targetId: tabTarget, url: replacement.url } } });
			for (const id of commands) {
				expect(cdp.messages.find(message => message.id === id)).toEqual({ id, result: {} });
			}
			expectNoRetirementSince(cdp, settledAt);
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			expect(ext.pending("attach")).toEqual([]);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({ id: pageId(2, "chrome/run-1"), url: replacement.url }),
			);
			const pageCommand = requestPageSession(bridge, connId);
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			const pageSession = cdp.sessionFor(pageCommand);
			if (!pageSession) throw new Error("attached replacement produced no page session");
			await expectPageUsable(bridge, ext, cdp, connId, pageSession);
		});

		// B13 — Injected-wire prediction at 7e5490dd: explicit attach captures the old object
		// before bridge.ts:1528, then :1540-1543 mints a session with its obsolete metadata.
		// B succeeds before A on the same adopted socket. First expected failure: original A
		// replies successfully instead of returning one truthful error for the replaced object.
		describe.each(["page", "tab"] as const)("%s target", kind => {
			it("rejects an obsolete explicit attach without minting a stale replacement session", async () => {
				const bridge = new RelayBridge({});
				const ext = new FakeExtSocket();
				const baseline = tab({ tabId: 1 });
				await connectInstanceEach(
					bridge,
					ext,
					"chrome",
					[baseline, tab({ tabId: 2, url: "https://example.com/original" })],
					[],
					"run-1",
				);
				await flush();
				const cdp = new FakeCdpSocket();
				const connId = bridge.cdpConnected(cdp);
				await flush();
				bridge.cdpMessage(
					connId,
					JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
				);
				await flush();
				const originalCommand = ++msgSeq;
				const target = `${kind === "page" ? "PAGE" : "TAB"}${instanceCode("chrome/run-1")}.2`;
				bridge.cdpMessage(
					connId,
					JSON.stringify({
						id: originalCommand,
						method: "Target.attachToTarget",
						params: { targetId: target, flatten: true },
					}),
				);
				await flush();
				const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
				if (!oldAttach) throw new Error("explicit attach started no RPC");
				bridge.extMessage(ext, helloWith([baseline]));
				await flush();
				const replacement = tab({ tabId: 2, url: "https://example.com/replacement", title: "Replacement" });
				bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
				await flush();
				const b = await attachReplacementPageBeforeOldResult(bridge, ext, cdp, connId, oldAttach);
				if (kind === "tab") {
					bridge.cdpMessage(
						connId,
						JSON.stringify({
							id: ++msgSeq,
							method: "Target.attachToTarget",
							params: { targetId: target, flatten: true },
						}),
					);
					await flush();
				}
				const sessions = cdp.attachedSessions();
				const attached = targetNotices(cdp, target, "Target.attachedToTarget");
				expect(attached).toHaveLength(1);
				expect(attached[0]).toMatchObject({
					params: { targetInfo: { type: kind, url: replacement.url, title: replacement.title } },
				});
				const settledAt = cdp.messages.length;
				await answerCapturedRpc(bridge, ext, oldAttach, { ok: true, result: {} });
				expectCommandError(cdp, originalCommand);
				expect(cdp.attachedSessions()).toEqual(sessions);
				expect(targetNotices(cdp, target, "Target.attachedToTarget")).toEqual(attached);
				expectNoRetirementSince(cdp, settledAt);
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({
						id: pageId(2, "chrome/run-1"),
						url: replacement.url,
					}),
				);
				expect(ext.rpcs("detach")).toEqual([]);
				await expectPageUsable(bridge, ext, cdp, connId, b.sessionId);
			});
		});

		// B13 — Injected-wire prediction at 7e5490dd: a valid createTab answer starts A;
		// bridge.ts:1599-1603 later uses old A's refusal to close by the replacement's shared key.
		// First expected failure: an extension removeTab RPC for B. The original create command
		// must still return one error, not a stale target id or an unanswered command.
		it("does not close a replacement when a create command's original attach is refused", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			await connectInstanceEach(bridge, ext, "chrome", [baseline], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, connId);
			for (const rpc of ext.pending("attach")) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			const originalCommand = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id: originalCommand,
					method: "Target.createTarget",
					params: { url: "https://example.com/created" },
				}),
			);
			await flush();
			const create = ext.pending("createTab")[0];
			if (!create) throw new Error("create command started no createTab RPC");
			await answerCapturedRpc(bridge, ext, create, {
				ok: true,
				result: { tab: tab({ tabId: 2, url: "https://example.com/created" }) },
			});
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!oldAttach) throw new Error("create result started no attach RPC");
			bridge.extMessage(ext, helloWith([baseline], [1]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const b = await attachReplacementPageBeforeOldResult(bridge, ext, cdp, connId, oldAttach);
			const sessions = cdp.attachedSessions();
			const settledAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, oldAttach, { ok: false, error: "original create attach refused" });
			const obsoleteCloses = ext.pending("removeTab").filter(rpc => rpc.tabId === 2);
			// The control awaits this erroneous close before replying; settle only captured ids.
			for (const rpc of obsoleteCloses) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expect(obsoleteCloses).toEqual([]);
			expectCommandError(cdp, originalCommand);
			expectNoRetirementSince(cdp, settledAt);
			expect(cdp.attachedSessions()).toEqual(sessions);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({
					id: pageId(2, "chrome/run-1"),
					url: replacement.url,
				}),
			);
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			await expectPageUsable(bridge, ext, cdp, connId, b.sessionId);
		});

		// B13 — Injected-wire prediction at 7e5490dd: explicit A waits behind old tab.detaching
		// at bridge.ts:2228. Omission/restoration replaces that object during the await.
		// First expected failure: settling the old detach issues an obsolete extra attach RPC.
		// A pre-await guard alone cannot prevent it; A must instead receive one error reply.
		it("rejects an obsolete attach after its old detach wait without issuing another attach", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			await connectInstanceEach(bridge, ext, "chrome", [baseline, tab({ tabId: 2 })], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			await flush();
			const oldSession = await attachPage(bridge, ext, cdp, connId, 2, "chrome/run-1");
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId: oldSession } }),
			);
			await flush();
			const oldDetach = ext.pending("detach").find(rpc => rpc.tabId === 2);
			if (!oldDetach) throw new Error("releasing the old session started no detach");
			const originalCommand = requestPageSession(bridge, connId);
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			expect(cdp.messages.some(message => message.id === originalCommand)).toBeFalse();
			bridge.extMessage(ext, helloWith([baseline]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const attaches = ext.rpcs("attach").length;
			const replacementCommand = requestPageSession(bridge, connId);
			await flush();
			const sessions = cdp.attachedSessions();
			const settledAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, oldDetach, { ok: true, result: {} });
			const attempts = ext.rpcs("attach").slice(attaches);
			// Answer even the control's obsolete request before the causal count assertion.
			for (const rpc of attempts) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			expect(attempts).toHaveLength(1);
			const replacementSession = cdp.sessionFor(replacementCommand);
			if (!replacementSession) throw new Error("replacement attach produced no page session");
			expectCommandError(cdp, originalCommand);
			expect(cdp.attachedSessions()).toEqual([...sessions, replacementSession]);
			expectNoRetirementSince(cdp, settledAt);
			expect(ext.rpcs("detach").map(rpc => rpc.id)).toEqual([oldDetach.id]);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({
					id: pageId(2, "chrome/run-1"),
					url: replacement.url,
				}),
			);
			await expectPageUsable(bridge, ext, cdp, connId, replacementSession);
		});

		// B13 — Injected-wire prediction at 7e5490dd: discard cancels A's waiter (:1849-1852),
		// revival joins that canceled attempt with retry enabled (:2234-2236). After replacement,
		// A's failure runs the old retry at :2266-2268 before the helper's continuation guard.
		// First expected failure: a third attach RPC for tab 2, despite B already owning sessions.
		it("does not retry an obsolete revived tab after its canceled attach fails", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			await connectInstanceEach(bridge, ext, "chrome", [baseline], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			await flush();
			await enableDiscoveryAndAutoAttach(bridge, connId);
			for (const rpc of ext.pending("attach")) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			const original = tab({ tabId: 2, url: "https://example.com/original" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: original }));
			await flush();
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!oldAttach) throw new Error("new tab started no attach");
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...original, discarded: true } }));
			await flush();
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: original }));
			await flush();
			expect(
				ext
					.pending("attach")
					.filter(rpc => rpc.tabId === 2)
					.map(rpc => rpc.id),
			).toEqual([oldAttach.id]);
			bridge.extMessage(ext, helloWith([baseline], [1]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const b = await attachReplacementPageBeforeOldResult(bridge, ext, cdp, connId, oldAttach);
			const sessions = cdp.attachedSessions();
			const settledAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, oldAttach, { ok: false, error: "discarded original attach failed" });
			const attempts = ext
				.rpcs("attach")
				.filter(rpc => rpc.tabId === 2)
				.map(rpc => rpc.id);
			for (const rpc of ext.pending("attach").filter(rpc => rpc.tabId === 2)) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: false, error: "unexpected obsolete retry" });
			}
			expect(attempts).toEqual([oldAttach.id, b.attach.id]);
			expectNoRetirementSince(cdp, settledAt);
			expect(cdp.attachedSessions()).toEqual(sessions);
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({
					id: pageId(2, "chrome/run-1"),
					url: replacement.url,
				}),
			);
			await expectPageUsable(bridge, ext, cdp, connId, b.sessionId);
		});

		// B13 — Injected-wire prediction at 7e5490dd: initial setAutoAttach waits at bridge.ts:1498
		// for every captured tab, so replacement B is attached (:2248) but holds no session while tab 1's
		// attach is held. Old discarded A's late success reaches :2250; :2092-2107 then see an attached,
		// unheld replacement. First expected failure: a detach RPC for B. Every frame is drained apart.
		it("does not detach an attached replacement while the initial auto-attach command waits for another tab", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			const original = tab({ tabId: 2, url: "https://example.com/original" });
			await connectInstanceEach(bridge, ext, "chrome", [baseline, original], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			await flush();
			const originalCommand = requestPageSession(bridge, connId);
			await flush();
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!oldAttach) throw new Error("original explicit attach started no RPC");
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...original, discarded: true } }));
			await flush();
			expectCommandError(cdp, originalCommand);
			bridge.extMessage(ext, helloWith([baseline]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const autoAttachCommand = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id: autoAttachCommand,
					method: "Target.setAutoAttach",
					params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
				}),
			);
			await flush();
			const heldAttach = ext.pending("attach").find(rpc => rpc.tabId === 1);
			const replacementAttach = ext.pending("attach").find(rpc => rpc.tabId === 2 && rpc.id !== oldAttach.id);
			if (!heldAttach || !replacementAttach)
				throw new Error("initial auto-attach did not request both current tabs");
			await answerCapturedRpc(bridge, ext, replacementAttach, { ok: true, result: {} });
			// B is attached, but the command emits sessions only after every captured tab settles.
			expect(cdp.attachedSessions()).toEqual([]);
			expect(cdp.messages.some(message => message.id === autoAttachCommand)).toBeFalse();
			const settledAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, oldAttach, { ok: true, result: {} });
			const obsoleteDetaches = ext.pending("detach").filter(rpc => rpc.tabId === 2);
			for (const rpc of obsoleteDetaches) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			await answerCapturedRpc(bridge, ext, heldAttach, { ok: true, result: {} });
			expect(obsoleteDetaches).toEqual([]);
			expectCommandError(cdp, originalCommand);
			expect(cdp.messages.find(message => message.id === autoAttachCommand)).toEqual({
				id: autoAttachCommand,
				result: {},
			});
			expectNoRetirementSince(cdp, settledAt);
			const replacementAttached = targetNotices(
				cdp,
				`TAB${instanceCode("chrome/run-1")}.2`,
				"Target.attachedToTarget",
			);
			expect(replacementAttached).toHaveLength(1);
			expect(replacementAttached[0]).toMatchObject({ params: { targetInfo: { url: replacement.url } } });
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			const targetsCommand = ++msgSeq;
			bridge.cdpMessage(connId, JSON.stringify({ id: targetsCommand, method: "Target.getTargets" }));
			await flush();
			expect(cdp.messages.find(message => message.id === targetsCommand)).toMatchObject({
				result: {
					targetInfos: expect.arrayContaining([
						expect.objectContaining({
							targetId: pageId(2, "chrome/run-1"),
							attached: true,
							url: replacement.url,
						}),
					]),
				},
			});
			const pageCommand = requestPageSession(bridge, connId);
			await flush();
			expect(ext.pending("attach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			const pageSession = cdp.sessionFor(pageCommand);
			if (!pageSession) throw new Error("attached replacement produced no page session");
			await expectPageUsable(bridge, ext, cdp, connId, pageSession);
		});

		// B13 — Injected-wire prediction at 7e5490dd: releasing the final page session starts
		// a focus reset and makes bridge.ts:2106 await its switch transition. Omission/restoration
		// can install and attach B during that wait. First expected failure: :2107 then sends
		// the old detach despite B's current holder. Same-object detach serialization is unchanged.
		it("does not send an old detach after a held switch reset when a replacement has a session", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			await connectInstanceEach(bridge, ext, "chrome", [baseline, tab({ tabId: 2 })], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			await flush();
			const oldSession = await attachPage(bridge, ext, cdp, connId, 2, "chrome/run-1");
			await setSwitch(bridge, ext, connId, oldSession, FOCUS, true);
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId: oldSession } }),
			);
			await flush();
			const reset = ext.pending("send").find(rpc => rpc.tabId === 2 && rpc.method === FOCUS);
			if (!reset) throw new Error("releasing the focus owner started no reset");
			expect(reset.params).toEqual({ enabled: false });
			expect(ext.rpcs("detach")).toEqual([]);
			bridge.extMessage(ext, helloWith([baseline]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const b = await attachReplacementPageBeforeOldResult(bridge, ext, cdp, connId);
			const sessions = cdp.attachedSessions();
			const settledAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, reset, { ok: true, result: {} });
			const obsoleteDetaches = ext.pending("detach").filter(rpc => rpc.tabId === 2);
			for (const rpc of obsoleteDetaches) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expect(obsoleteDetaches).toEqual([]);
			expectNoRetirementSince(cdp, settledAt);
			expect(cdp.attachedSessions()).toEqual(sessions);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({
					id: pageId(2, "chrome/run-1"),
					url: replacement.url,
				}),
			);
			await expectPageUsable(bridge, ext, cdp, connId, b.sessionId);
		});
	});

	it("replaces the socket, resets runtime state, and keeps the registry when the same instance reconnects", async () => {
		const bridge = new RelayBridge({});
		const first = new FakeExtSocket();
		connectInstance(bridge, first, "chrome", [
			tab({ tabId: 1, title: "Chrome tab", url: "https://chrome.example/" }),
		]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const session = await attachPage(bridge, first, cdp, connId, 1, "chrome");
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId: session, method: "Runtime.enable" }));
		await flush();
		ack(bridge, first, "send");
		await flush();
		ack(bridge, first, "send");
		await flush();
		expect(first.rpcs("send").map(rpc => rpc.method)).toEqual(["Runtime.disable", "Runtime.enable"]);
		// Service-worker restart: a new socket helloes for the same instance.
		const second = new FakeExtSocket();
		connectInstance(bridge, second, "chrome", [
			tab({ tabId: 1, title: "Chrome tab", url: "https://chrome.example/" }),
		]);
		expect(first.closed).toBe(true);
		// One listing per physical tab, not one per connection.
		expect(bridge.listTargets()).toHaveLength(1);
		// The runtime reset must reach the replacement socket: a fresh
		// Runtime.enable has to re-run the disable/enable cycle instead of
		// short-circuiting on stale rootRuntimeEnabled state.
		const newSession = await attachPage(bridge, second, cdp, connId, 1, "chrome");
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId: newSession, method: "Runtime.enable" }));
		await flush();
		expect(second.pending("send").map(rpc => rpc.method)).toEqual(["Runtime.disable"]);
		ack(bridge, second, "send");
		await flush();
		expect(second.pending("send").map(rpc => rpc.method)).toEqual(["Runtime.enable"]);
	});

	it("routes rpcs to the browser instance that owns the tab", async () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		const edge = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [
			tab({ tabId: 1, title: "Chrome tab", url: "https://chrome.example/" }),
		]);
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1, title: "Edge tab", url: "https://edge.example/" })]);
		const chromeCdp = new FakeCdpSocket();
		const chromeConn = bridge.cdpConnected(chromeCdp);
		const edgeCdp = new FakeCdpSocket();
		const edgeConn = bridge.cdpConnected(edgeCdp);
		// Same chrome tabId (1) in both browsers: routing must disambiguate by instance.
		const chromeSession = await attachPage(bridge, chrome, chromeCdp, chromeConn, 1, "chrome");
		const edgeSession = await attachPage(bridge, edge, edgeCdp, edgeConn, 1, "edge");
		bridge.cdpMessage(
			chromeConn,
			JSON.stringify({ id: ++msgSeq, sessionId: chromeSession, method: "Runtime.enable" }),
		);
		bridge.cdpMessage(edgeConn, JSON.stringify({ id: ++msgSeq, sessionId: edgeSession, method: "Runtime.enable" }));
		await flush();
		const chromeSends = chrome.rpcs("send").map(rpc => rpc.tabId);
		const edgeSends = edge.rpcs("send").map(rpc => rpc.tabId);
		expect(chromeSends).toEqual([1]);
		expect(edgeSends).toEqual([1]);
	});

	it("opens new tabs in the browser showing the first selected tab, not the one that reconnected last", () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [tab({ tabId: 1, active: true })]);
		connectInstance(bridge, new FakeExtSocket(), "edge", [tab({ tabId: 1, active: true })]);
		// Edge's service worker restarts and says hello again.
		const edge = new FakeExtSocket();
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1, active: true })]);
		const connId = bridge.cdpConnected(new FakeCdpSocket());
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, method: "Target.createTarget", params: {} }));
		expect(chrome.rpcs("createTab")).toHaveLength(1);
		expect(edge.rpcs("createTab")).toHaveLength(0);
	});

	it("opens new tabs in the browser of a tab the client already drives", async () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		const edge = new FakeExtSocket();
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1 })]);
		// Chrome both shows the selected tab and said hello last.
		connectInstance(bridge, chrome, "chrome", [tab({ tabId: 1, active: true })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp, pageId(1, "edge"));
		await attachPage(bridge, edge, cdp, connId, 1, "edge");
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, method: "Target.createTarget", params: {} }));
		expect(edge.rpcs("createTab")).toHaveLength(1);
		expect(chrome.rpcs("createTab")).toHaveLength(0);
	});

	it("opens a new tab in the browser of nearTargetId after the user closed that tab", () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		const edge = new FakeExtSocket();
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1 })]);
		connectInstance(bridge, chrome, "chrome", [tab({ tabId: 1, active: true })]);
		bridge.extMessage(edge, JSON.stringify({ t: "tabRemoved", tabId: 1 }));
		const connId = bridge.cdpConnected(new FakeCdpSocket());
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: ++msgSeq,
				method: "Target.createTarget",
				params: { url: "about:blank", nearTargetId: `PAGE${instanceCode("edge")}.1` },
			}),
		);
		expect(edge.rpcs("createTab")).toHaveLength(1);
		expect(chrome.rpcs("createTab")).toHaveLength(0);
	});

	it("waits for the browser of nearTargetId to reconnect instead of opening the tab in another browser", async () => {
		const bridge = new RelayBridge({});
		const edge = new FakeExtSocket();
		const chrome = new FakeExtSocket();
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1 })]);
		connectInstance(bridge, chrome, "chrome", [tab({ tabId: 1, active: true })]);
		bridge.extClosed(edge);
		const connId = bridge.cdpConnected(new FakeCdpSocket());
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: ++msgSeq,
				method: "Target.createTarget",
				params: { url: "about:blank", nearTargetId: `PAGE${instanceCode("edge")}.1` },
			}),
		);
		await flush();
		expect(chrome.rpcs("createTab")).toHaveLength(0);
		const back = new FakeExtSocket();
		connectInstance(bridge, back, "edge", [tab({ tabId: 1 })]);
		await flush();
		expect(back.rpcs("createTab")).toHaveLength(1);
		expect(chrome.rpcs("createTab")).toHaveLength(0);
	});

	it("opens the tab in another browser once the browser of nearTargetId stays offline past its reconnect window", async () => {
		jest.useFakeTimers();
		try {
			const bridge = new RelayBridge({});
			const edge = new FakeExtSocket();
			const chrome = new FakeExtSocket();
			connectInstance(bridge, edge, "edge", [tab({ tabId: 1 })]);
			connectInstance(bridge, chrome, "chrome", [tab({ tabId: 1, active: true })]);
			bridge.extClosed(edge);
			const connId = bridge.cdpConnected(new FakeCdpSocket());
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id: ++msgSeq,
					method: "Target.createTarget",
					params: { url: "about:blank", nearTargetId: `PAGE${instanceCode("edge")}.1` },
				}),
			);
			await flush();
			jest.advanceTimersByTime(12_000);
			await flush();
			expect(chrome.rpcs("createTab")).toHaveLength(1);
		} finally {
			jest.useRealTimers();
		}
	});

	it("retires a browser's targets once it restarted, so an old target id never names a tab that reuses its id", async () => {
		const bridge = new RelayBridge({});
		const before = new FakeExtSocket();
		connectInstance(bridge, before, "chrome", [tab({ tabId: 7 })], [], "run-1");
		const oldTarget = bridge.listTargets()[0]?.id;
		// A service-worker restart keeps the browser run, and with it the target id.
		const reconnected = new FakeExtSocket();
		connectInstance(bridge, reconnected, "chrome", [tab({ tabId: 7 })], [], "run-1");
		expect(bridge.listTargets().map(target => target.id)).toEqual([oldTarget]);
		// Chrome restarted: tab 7 is now a page the user opened.
		const restarted = new FakeExtSocket();
		connectInstance(bridge, restarted, "chrome", [tab({ tabId: 7, url: "https://mail.example/" })], [], "run-2");
		expect(bridge.listTargets().map(target => target.id)).not.toContain(oldTarget);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const closeId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: closeId, method: "Target.closeTarget", params: { targetId: oldTarget } }),
		);
		await flush();
		expect(cdp.messages.find(message => message.id === closeId)).toHaveProperty("error");
		expect(restarted.rpcs("removeTab")).toHaveLength(0);
	});

	it("closes a tab Chrome creates after the createTab RPC timed out", async () => {
		jest.useFakeTimers();
		try {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			connect(bridge, ext, []);
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const createId = ++msgSeq;
			bridge.cdpMessage(connId, JSON.stringify({ id: createId, method: "Target.createTarget", params: {} }));
			await flush();
			jest.advanceTimersByTime(20_000);
			await flush();
			expect(cdp.messages.find(message => message.id === createId)).toHaveProperty("error");
			// Chrome answers late: nobody learned the tab's id, so the relay closes it.
			ack(bridge, ext, "createTab", { tab: tab({ tabId: 9 }) });
			await flush();
			expect(ext.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([9]);
		} finally {
			jest.useRealTimers();
		}
	});

	it("forgets a timed-out createTab once its late window passes, so a wedged extension cannot grow the relay", async () => {
		jest.useFakeTimers();
		try {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			connect(bridge, ext, []);
			const connId = bridge.cdpConnected(new FakeCdpSocket());
			bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, method: "Target.createTarget", params: {} }));
			await flush();
			jest.advanceTimersByTime(20_000 + 60_000);
			await flush();
			// The relay no longer tracks the request, so an answer this late changes nothing.
			ack(bridge, ext, "createTab", { tab: tab({ tabId: 9 }) });
			await flush();
			expect(ext.rpcs("removeTab")).toHaveLength(0);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("closeRelayTarget", () => {
	/** A browser-level channel onto one bridge connection, as the tab supervisor's root connection is. */
	function channel(bridge: RelayBridge): Pick<CDPSession, "send"> {
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const send = async (method: string, params: object = {}): Promise<unknown> => {
			const id = ++msgSeq;
			bridge.cdpMessage(connId, JSON.stringify({ id, method, params }));
			await flush();
			const reply = cdp.messages.find(msg => msg.id === id);
			if (!reply) throw new Error(`no reply to ${method}`);
			if ("error" in reply) throw new Error(JSON.stringify(reply.error));
			return reply.result;
		};
		return { send } as unknown as Pick<CDPSession, "send">;
	}

	it("does not report a tab closed while its browser's extension is offline, and closes it once that browser reconnects", async () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [tab({ tabId: 7 }), tab({ tabId: 8 })]);
		bridge.extClosed(chrome);
		expect(await closeRelayTarget(channel(bridge), `PAGE${instanceCode("chrome")}.7`)).toBeFalse();
		const back = new FakeExtSocket();
		connectInstance(bridge, back, "chrome", [tab({ tabId: 7 }), tab({ tabId: 8 })]);
		expect(back.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([7]);
		// It drops again before closing the tab: the next reconnect closes it.
		bridge.extClosed(back);
		await flush();
		const again = new FakeExtSocket();
		connectInstance(bridge, again, "chrome", [tab({ tabId: 7 }), tab({ tabId: 8 })]);
		expect(again.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([7]);
	});

	it("closes a tab whose close its browser dropped mid-call once that browser reconnects", async () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [tab({ tabId: 7 })]);
		const connId = bridge.cdpConnected(new FakeCdpSocket());
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: ++msgSeq,
				method: "Target.closeTarget",
				params: { targetId: `PAGE${instanceCode("chrome")}.7` },
			}),
		);
		await flush();
		expect(chrome.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([7]);
		bridge.extClosed(chrome);
		await flush();
		const back = new FakeExtSocket();
		connectInstance(bridge, back, "chrome", [tab({ tabId: 7 })]);
		expect(back.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([7]);
	});

	it("does not close a tab whose id now shows another page when its browser reconnects", async () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [tab({ tabId: 7 })]);
		bridge.extClosed(chrome);
		expect(await closeRelayTarget(channel(bridge), `PAGE${instanceCode("chrome")}.7`)).toBeFalse();
		// Chrome restarted meanwhile: tab 7 is a page the user opened.
		const back = new FakeExtSocket();
		connectInstance(bridge, back, "chrome", [tab({ tabId: 7, url: "https://mail.example/" })]);
		expect(back.rpcs("removeTab")).toHaveLength(0);
	});

	it("reports a tab the relay no longer knows as closed", async () => {
		const bridge = new RelayBridge({});
		connectInstance(bridge, new FakeExtSocket(), "chrome", [tab({ tabId: 7 })]);
		expect(await closeRelayTarget(channel(bridge), `PAGE${instanceCode("chrome")}.8`)).toBeTrue();
	});
});

describe("RelayBridge last-hello fallback and offline instance pruning", () => {
	it("falls back to a live instance for browser-wide requests when the last hello goes offline", async () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		const edge = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [
			tab({ tabId: 1, title: "Chrome tab", url: "https://chrome.example/" }),
		]);
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1, title: "Edge tab", url: "https://edge.example/" })]);
		bridge.extClosed(edge);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: ++msgSeq,
				method: "Target.createTarget",
				params: { url: "https://example.com/" },
			}),
		);
		expect(chrome.rpcs("createTab")).toHaveLength(1);
		expect(edge.rpcs("createTab")).toHaveLength(0);
		ack(bridge, chrome, "createTab", {
			tab: tab({ tabId: 9, title: "Created", url: "https://example.com/9" }),
		});
		await flush();
		expect(bridge.versionInfo("ws://relay").Browser).toBe("Chrome/151.0.0.0");
		expect(bridge.listTargets().map(t => t.title)).toContain("Created");
	});

	it("hides tabs of an instance whose socket went offline", () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		const edge = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [
			tab({ tabId: 1, title: "Chrome tab", url: "https://chrome.example/" }),
		]);
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1, title: "Edge tab", url: "https://edge.example/" })]);
		bridge.extClosed(edge);
		expect(bridge.listTargets().map(t => t.title)).toEqual(["Chrome tab"]);
		// The registry survives for the reconnect; the hello re-adds the tab.
		const edge2 = new FakeExtSocket();
		connectInstance(bridge, edge2, "edge", [tab({ tabId: 1, title: "Edge tab", url: "https://edge.example/" })]);
		expect(bridge.listTargets().map(t => t.title)).toEqual(["Chrome tab", "Edge tab"]);
	});
});

describe("RelayBridge page-session target lifecycle", () => {
	it("opens, activates and closes targets a page session asks for in that page's browser", async () => {
		const bridge = new RelayBridge({});
		const chrome = new FakeExtSocket();
		const edge = new FakeExtSocket();
		connectInstance(bridge, chrome, "chrome", [
			tab({ tabId: 1, title: "Chrome tab", url: "https://chrome.example/" }),
		]);
		// Edge helloes last, so browser-wide creates go there.
		connectInstance(bridge, edge, "edge", [tab({ tabId: 1, title: "Edge tab", url: "https://edge.example/" })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, chrome, cdp, connId, 1, "chrome");
		const send = async (method: string, params: Record<string, unknown>) => {
			const id = ++msgSeq;
			bridge.cdpMessage(connId, JSON.stringify({ id, sessionId, method, params }));
			await flush();
			return id;
		};
		const reply = (id: number) => cdp.messages.find(message => message.id === id);
		const created = `PAGE${instanceCode("chrome")}.9`;

		const createId = await send("Target.createTarget", { url: "https://example.com/", newWindow: true });
		ack(bridge, chrome, "createTab", { tab: tab({ tabId: 9, title: "Created", url: "https://example.com/" }) });
		await flush();
		const activateId = await send("Target.activateTarget", { targetId: created });
		ack(bridge, chrome, "activateTab");
		await flush();
		const closeId = await send("Target.closeTarget", { targetId: created });
		ack(bridge, chrome, "removeTab");
		await flush();

		// Sent raw, Chrome would open its own window and answer with an id the relay cannot resolve.
		expect(chrome.rpcs("send").map(rpc => rpc.method)).toEqual([]);
		expect(edge.rpcs("createTab")).toHaveLength(0);
		expect(chrome.rpcs("createTab").map(rpc => rpc.url)).toEqual(["https://example.com/"]);
		expect(reply(createId)).toMatchObject({ sessionId, result: { targetId: created } });
		expect(chrome.rpcs("activateTab").map(rpc => rpc.tabId)).toEqual([9]);
		expect(reply(activateId)?.result).toEqual({});
		expect(chrome.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([9]);
		expect(reply(closeId)?.result).toEqual({ success: true });
	});

	it("fails a page session's activate or close of a target the relay does not know", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		const ids: number[] = [];
		for (const [method, params] of [
			["Target.activateTarget", { targetId: "2E08A730A7A82AC514A041D202746564" }],
			["Target.activateTarget", { targetId: `PAGE${ANON}.9` }],
			["Target.activateTarget", {}],
			["Target.closeTarget", { targetId: "2E08A730A7A82AC514A041D202746564" }],
		] as const) {
			const id = ++msgSeq;
			ids.push(id);
			bridge.cdpMessage(connId, JSON.stringify({ id, sessionId, method, params }));
		}
		await flush();

		for (const id of ids) {
			expect(cdp.messages.find(message => message.id === id)).toMatchObject({
				sessionId,
				error: { message: expect.stringContaining("No target with id") },
			});
		}
		expect(ext.rpcs("send")).toHaveLength(0);
		expect(ext.rpcs("activateTab")).toHaveLength(0);
		expect(ext.rpcs("removeTab")).toHaveLength(0);
	});
});
describe("RelayBridge auto-attach gating", () => {
	function destroyedIds(cdp: FakeCdpSocket): string[] {
		const ids: string[] = [];
		for (const m of cdp.messages) {
			if (m.method !== "Target.targetDestroyed") continue;
			const params = m.params;
			if (params && typeof params === "object" && "targetId" in params && typeof params.targetId === "string") {
				ids.push(params.targetId);
			}
		}
		return ids;
	}

	function attachedIds(cdp: FakeCdpSocket): string[] {
		const ids: string[] = [];
		for (const m of cdp.messages) {
			if (m.method !== "Target.attachedToTarget") continue;
			const params = m.params;
			if (!(params && typeof params === "object" && "targetInfo" in params)) continue;
			const info = params.targetInfo;
			if (info && typeof info === "object" && "targetId" in info && typeof info.targetId === "string") {
				ids.push(info.targetId);
			}
		}
		return ids;
	}

	it("hides tabs from legacy extensions while allowing supported browsers through the relay", () => {
		const bridge = new RelayBridge();
		const legacy = new FakeExtSocket();
		bridge.extConnected(legacy);
		bridge.extMessage(
			legacy,
			JSON.stringify({
				t: "hello",
				userAgent: "test",
				browserVersion: "Chrome/150.0.0.0",
				tabs: [tab({ tabId: 1 })],
				attachedTabIds: [],
			}),
		);
		const supported = new FakeExtSocket();
		connectInstance(bridge, supported, "supported", [tab({ tabId: 2 })]);

		expect(bridge.listTargets().map(target => target.id)).toEqual([`PAGE${instanceCode("supported")}.2`]);
		expect(bridge.versionInfo("ws://relay/cdp").ompExtensionDiscardedTabsProtocol).toBe("1");
	});

	it("eagerly attaches live tabs and retracts discarded tabs", async () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1, discarded: true }), tab({ tabId: 2 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flush();
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: ++msgSeq,
				method: "Target.setAutoAttach",
				params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: true },
			}),
		);
		ack(bridge, ext, "attach");
		await flush();

		expect(ext.rpcs("attach").map(r => r.tabId)).toEqual([2]);
		const attached = attachedIds(cdp);
		expect(attached).toContain(`TAB${ANON}.2`);
		expect(attached).not.toContain(`TAB${ANON}.1`);
		// The discarded tab was announced by setDiscoverTargets. Retract it
		// so Puppeteer's connect() can finish.
		expect(destroyedIds(cdp)).toContain(`PAGE${ANON}.1`);
	});

	it("announces revived tabs and retracts discarded tabs", async () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1, discarded: true }), tab({ tabId: 2 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flush();
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach", params: { autoAttach: true } }),
		);
		ack(bridge, ext, "attach");
		await flush();

		// Chrome reloads the discarded tab when the user activates it.
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, discarded: false }) }));
		ack(bridge, ext, "attach");
		await flush();
		expect(attachedIds(cdp)).toContain(`TAB${ANON}.1`);

		// A previously attached tab becomes discarded.
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 2, discarded: true }) }));
		await flush();
		expect(destroyedIds(cdp)).toContain(`PAGE${ANON}.2`);
		expect(ext.rpcs("detach").map(r => r.tabId)).toContain(2);
		ack(bridge, ext, "detach");
	});

	it("announces and attaches a tab again once its URL changes after Chrome refused its reattach", async () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		// Tab 2 is another relay tab in use, so the auto-attaching connection stays open throughout.
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flush();
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach", params: { autoAttach: true } }),
		);
		ack(bridge, ext, "attach");
		await flush();
		const attachedTab1 = () => attachedIds(cdp).filter(id => id === `TAB${ANON}.1`).length;
		expect(attachedTab1()).toBe(1);

		// Another extension's frame loads in tab 1: Chrome detaches, and refuses the reattach while the frame is there.
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed" }));
		await flush();
		nack(bridge, ext, "attach", "Cannot access a chrome-extension:// URL of different extension");
		await flush();
		expect(bridge.listTargets().map(t => t.id)).toEqual([`PAGE${ANON}.2`]);

		// The frame is gone and the user navigates: the tab is announced and attached on the open connection again.
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, url: "https://example.com/next" }) }),
		);
		await flush();
		expect(ext.pending("attach").map(r => r.tabId)).toEqual([1]);
		ack(bridge, ext, "attach");
		await flush();
		expect(attachedTab1()).toBe(2);
	});

	it("attaches and groups a tab Chrome refused over another extension's frame once a worker claims it", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach", params: { autoAttach: true } }),
		);
		ack(bridge, ext, "attach");
		await flush();
		// Unclaimed when Chrome detached it, the tab is refused with the frame left in place, and hidden.
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 1, reason: "target_closed" }));
		await flush();
		expect(ext.pending("attach").map(r => [r.tabId, r.clearForeignFrames])).toEqual([[1, false]]);
		nack(bridge, ext, "attach", "Cannot access a chrome-extension:// URL of different extension");
		await flush();
		expect(bridge.listTargets().map(t => t.id)).toEqual([`PAGE${ANON}.2`]);

		// The supervisor re-adopts the tab on a new worker, which claims it before anything else.
		bridge.cdpConnected(new FakeCdpSocket(), pageId(1));
		await flush();
		expect(ext.pending("attach").map(r => [r.tabId, r.clearForeignFrames])).toEqual([[1, true]]);
		expect(ext.rpcs("group").map(r => r.tabIds)).toEqual([[1]]);
		ack(bridge, ext, "attach");
		await flush();
		expect(bridge.listTargets().map(t => t.id)).toEqual([`PAGE${ANON}.1`, `PAGE${ANON}.2`]);
	});

	it("does not reattach an initially discovered tab discarded during attach", async () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flush();
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach", params: { autoAttach: true } }),
		);
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, discarded: true }) }));
		ack(bridge, ext, "attach");
		await flush();
		expect(destroyedIds(cdp)).toContain(`PAGE${ANON}.1`);
		expect(attachedIds(cdp)).not.toContain(`TAB${ANON}.1`);
		expect(ext.rpcs("detach").map(r => r.tabId)).toEqual([1]);
	});

	it("does not reattach a newly announced tab discarded during attach", async () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		connect(bridge, ext, []);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flush();
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach", params: { autoAttach: true } }),
		);
		await flush();
		bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 1 }) }));
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, discarded: true }) }));
		ack(bridge, ext, "attach");
		await flush();
		expect(destroyedIds(cdp)).toContain(`PAGE${ANON}.1`);
		expect(attachedIds(cdp)).not.toContain(`TAB${ANON}.1`);
		expect(ext.rpcs("detach").map(r => r.tabId)).toEqual([1]);
	});

	it("releases auto-attach promptly and retries after an in-flight attach fails on discard", async () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flush();
		const setAutoAttachId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: setAutoAttachId, method: "Target.setAutoAttach", params: { autoAttach: true } }),
		);
		expect(ext.pending("attach")).toHaveLength(1);

		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, discarded: true }) }));
		try {
			await flush();
			expect(cdp.messages.some(message => message.id === setAutoAttachId && "result" in message)).toBe(true);
		} finally {
			nack(bridge, ext, "attach", "discarded tab");
			await flush();
		}

		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1 }) }));
		await flush();
		ack(bridge, ext, "attach");
		await flush();
		expect(bridge.listTargets().map(target => target.id)).toContain(`PAGE${ANON}.1`);
		expect(attachedIds(cdp)).toContain(`TAB${ANON}.1`);
	});

	it("rejects stale explicit attachment requests for discarded targets without an extension RPC", async () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flush();
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, discarded: true }) }));
		const attachId = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({
				id: attachId,
				method: "Target.attachToTarget",
				params: { targetId: `PAGE${ANON}.1`, flatten: true },
			}),
		);
		await flush();
		const reply = cdp.messages.find(message => message.id === attachId);
		expect(reply && "error" in reply).toBe(true);
		expect(ext.rpcs("attach")).toHaveLength(0);
	});

	it("announces to discovering clients the tabs a browser brings in its hello", async () => {
		const bridge = new RelayBridge();
		connectInstance(bridge, new FakeExtSocket(), "first", [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flush();
		// A second browser connects with a tab the client has never seen, as one does whose extension says
		// hello after its tabs already exist.
		connectInstance(bridge, new FakeExtSocket(), "second", [tab({ tabId: 5, title: "First" })]);
		await flush();
		const second = `PAGE${instanceCode("second")}.5`;
		expect(bridge.listTargets().map(target => target.id)).toContain(second);
		const created = cdp.messages.filter(
			m => m.method === "Target.targetCreated" && JSON.stringify(m.params).includes(`"${second}"`),
		);
		expect(created).toHaveLength(1);
	});

	it("reannounces a held tab on revival without attaching it while discarded", async () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach", params: { autoAttach: true } }),
		);
		ack(bridge, ext, "attach");
		await flush();
		expect(attachedIds(cdp)).toContain(`TAB${ANON}.1`);

		const replacement = new FakeExtSocket();
		connect(bridge, replacement, [tab({ tabId: 1, discarded: true })]);
		const discardedAttempts = replacement.rpcs("attach").length;
		nack(bridge, replacement, "attach");
		await flush();

		bridge.extMessage(replacement, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1 }) }));
		ack(bridge, replacement, "attach");
		await flush();

		expect(discardedAttempts).toBe(0);
		expect(bridge.listTargets().map(target => target.id)).toContain(`PAGE${ANON}.1`);
		expect(replacement.rpcs("attach").map(rpc => rpc.tabId)).toEqual([1]);
		expect(attachedIds(cdp).filter(id => id === `TAB${ANON}.1`)).toHaveLength(2);
	});
	it("clears cancelled attach state when a discarded extension reconnects", async () => {
		const bridge = new RelayBridge();
		const firstExtension = new FakeExtSocket();
		connect(bridge, firstExtension, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.setAutoAttach", params: { autoAttach: true } }),
		);
		await flush();
		expect(firstExtension.pending("attach")).toHaveLength(1);
		bridge.extMessage(firstExtension, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, discarded: true }) }));

		const replacement = new FakeExtSocket();
		connect(bridge, replacement, [tab({ tabId: 1, discarded: true })]);
		await flush();
		expect(replacement.rpcs("attach")).toHaveLength(0);

		bridge.extMessage(replacement, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1 }) }));
		await flush();
		expect(replacement.pending("attach")).toHaveLength(1);
		bridge.extMessage(replacement, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1, discarded: true }) }));
		nack(bridge, replacement, "attach", "discarded tab again");
		await flush();

		bridge.extMessage(replacement, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 1 }) }));
		await flush();
		ack(bridge, replacement, "attach");
		await flush();
		expect(attachedIds(cdp)).toContain(`TAB${ANON}.1`);
	});
});

describe("RelayBridge front app on a window omp's input opens", () => {
	/** A relay reading the front app as `n` (the read count), recording each app it holds in front and for how long. */
	function frontAppRecorder(): { holds: Array<{ app: number; ms: number }>; frontApp: () => FrontApp } {
		const holds: Array<{ app: number; ms: number }> = [];
		let reads = 0;
		return {
			holds,
			frontApp: () => {
				const app = ++reads;
				return {
					keepInFront: async ms => {
						holds.push({ app, ms });
						return 1;
					},
				};
			},
		};
	}

	async function sendInput(bridge: RelayBridge, ext: FakeExtSocket, connId: number, sessionId: string): Promise<void> {
		for (const type of ["mousePressed", "mouseReleased"]) {
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id: ++msgSeq,
					sessionId,
					method: "Input.dispatchMouseEvent",
					params: { type, x: 5, y: 5 },
				}),
			);
		}
		ack(bridge, ext, "send");
		await flush();
	}

	/** The tab's page (or, with `sessionId`, a frame of it on a child session) opening a window. */
	function windowOpen(bridge: RelayBridge, ext: FakeExtSocket, tabId: number, sessionId?: string): void {
		const params = { url: "https://example.com/", windowName: "", windowFeatures: [], userGesture: true };
		bridge.extMessage(ext, JSON.stringify({ t: "cdpEvent", tabId, sessionId, method: "Page.windowOpen", params }));
	}

	it("holds the app that was in front at omp's input to a tab in front once that tab's page opens a window", async () => {
		const { holds, frontApp } = frontAppRecorder();
		const bridge = new RelayBridge();
		bridge.keepFrontAppWith(frontApp);
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 }), tab({ tabId: 9, active: true })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const first = await attachPage(bridge, ext, cdp, connId, 1);
		const second = await attachPage(bridge, ext, cdp, connId, 2);
		// Reading the page reads no front app; only input can make Chrome open and show a window.
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, sessionId: first, method: "Runtime.evaluate", params: {} }),
		);
		ack(bridge, ext, "send");
		// Reads 1 and 2 for tab 1, then 3 and 4 for omp's other tab.
		await sendInput(bridge, ext, connId, first);
		await sendInput(bridge, ext, connId, second);

		// The click opens two windows; the user's own tab opens one of its own.
		windowOpen(bridge, ext, 1);
		windowOpen(bridge, ext, 1);
		windowOpen(bridge, ext, 9);
		await flush();
		expect(holds).toEqual([{ app: 2, ms: 500 }]);
		// A frame of omp's other tab opens one, reported on the frame's own session.
		windowOpen(bridge, ext, 2, "CHILD1");
		await flush();
		expect(holds).toEqual([
			{ app: 2, ms: 500 },
			{ app: 4, ms: 500 },
		]);
		// Once that hold is over, a later window does not bring back the app read for the same input.
		windowOpen(bridge, ext, 1);
		await flush();
		expect(holds).toHaveLength(2);
	});

	it.each([
		{ case: "no input of omp's came before it", inputTab: null, after: 0 },
		{ case: "omp's last input to its tab was over a second before it", inputTab: 1, after: 1_001 },
		{ case: "omp's input went to another of its tabs", inputTab: 2, after: 0 },
	])("holds no app in front for a window when $case", async ({ inputTab, after }) => {
		jest.useFakeTimers();
		try {
			const { holds, frontApp } = frontAppRecorder();
			const bridge = new RelayBridge();
			bridge.keepFrontAppWith(frontApp);
			const ext = new FakeExtSocket();
			connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })]);
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const opener = await attachPage(bridge, ext, cdp, connId, 1);
			const other = await attachPage(bridge, ext, cdp, connId, 2);
			if (inputTab !== null) await sendInput(bridge, ext, connId, inputTab === 1 ? opener : other);
			jest.advanceTimersByTime(after);
			windowOpen(bridge, ext, 1);
			await flush();
			expect(holds).toEqual([]);
		} finally {
			jest.useRealTimers();
		}
	});

	it("reads the front app only on omp's inputs that can open a window, not on moves, key-ups or inserted text", async () => {
		const { holds, frontApp } = frontAppRecorder();
		const bridge = new RelayBridge();
		bridge.keepFrontAppWith(frontApp);
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		const send = async (method: string, params: Record<string, unknown>): Promise<void> => {
			bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method, params }));
			ack(bridge, ext, "send");
			await flush();
		};
		await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
		await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 5, y: 5, deltaX: 0, deltaY: 10 });
		await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a" });
		await send("Input.insertText", { text: "a" });
		windowOpen(bridge, ext, 1);
		await flush();
		expect(holds).toEqual([]);
		// The first read, at the key going down.
		await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
		windowOpen(bridge, ext, 1);
		await flush();
		expect(holds).toEqual([{ app: 1, ms: 500 }]);
	});

	it("still forwards omp's input when reading the front app throws, and stops reading it", async () => {
		let reads = 0;
		const bridge = new RelayBridge();
		bridge.keepFrontAppWith(() => {
			reads++;
			throw new Error("macOSFrontApp is missing from this native addon");
		});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		const sent = ext.rpcs("send").length;
		await sendInput(bridge, ext, connId, sessionId);
		const inputs = ext.rpcs("send").slice(sent);
		expect(inputs.map(rpc => rpc.method)).toEqual(["Input.dispatchMouseEvent", "Input.dispatchMouseEvent"]);
		const replies = cdp.messages.filter(m => typeof m.id === "number" && m.id > msgSeq - 2);
		expect(replies.every(m => "result" in m && !("error" in m))).toBe(true);
		expect(reads).toBe(1);
	});

	it("reads no front app while a hold runs, so a window opened after it never holds the browser in front", async () => {
		let reads = 0;
		const holds: number[] = [];
		const ends: Array<() => void> = [];
		const bridge = new RelayBridge();
		bridge.keepFrontAppWith(() => {
			const app = ++reads;
			return {
				keepInFront: () => {
					holds.push(app);
					const { promise, resolve } = Promise.withResolvers<number>();
					ends.push(() => resolve(1));
					return promise;
				},
			};
		});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		await sendInput(bridge, ext, connId, sessionId);
		windowOpen(bridge, ext, 1);
		await flush();
		expect(holds).toEqual([2]);
		// The browser is in front while the hold runs; omp clicks again, and that click's window comes during the
		// hold and once more after it.
		await sendInput(bridge, ext, connId, sessionId);
		windowOpen(bridge, ext, 1);
		for (const end of ends) end();
		await flush();
		windowOpen(bridge, ext, 1);
		await flush();
		expect(reads).toBe(2);
		expect(holds).toEqual([2]);
	});

	it("ends a hold at its deadline even while the native hold has not settled", async () => {
		jest.useFakeTimers();
		try {
			let reads = 0;
			const holds: number[] = [];
			const bridge = new RelayBridge();
			// The native hold is still queued behind other native work: it never settles here.
			bridge.keepFrontAppWith(() => {
				const app = ++reads;
				return {
					keepInFront: () => {
						holds.push(app);
						return Promise.withResolvers<number>().promise;
					},
				};
			});
			const ext = new FakeExtSocket();
			connect(bridge, ext, [tab({ tabId: 1 })]);
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
			await sendInput(bridge, ext, connId, sessionId);
			windowOpen(bridge, ext, 1);
			await flush();
			jest.advanceTimersByTime(500);
			// The next click's window, after the first hold's 500 ms.
			await sendInput(bridge, ext, connId, sessionId);
			windowOpen(bridge, ext, 1);
			await flush();
			expect(holds).toEqual([2, 4]);
		} finally {
			jest.useRealTimers();
		}
	});

	it("keeps a rejected native hold guarded until its original deadline", async () => {
		jest.useFakeTimers();
		try {
			let reads = 0;
			const holds: number[] = [];
			const bridge = new RelayBridge();
			bridge.keepFrontAppWith(() => {
				const app = ++reads;
				return {
					keepInFront: async () => {
						holds.push(app);
						throw new Error("desktop control is busy");
					},
				};
			});
			const ext = new FakeExtSocket();
			connect(bridge, ext, [tab({ tabId: 1 })]);
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
			await sendInput(bridge, ext, connId, sessionId);
			windowOpen(bridge, ext, 1);
			await flush();
			await sendInput(bridge, ext, connId, sessionId);
			windowOpen(bridge, ext, 1);
			await flush();
			expect(reads).toBe(2);
			expect(holds).toEqual([2]);
			jest.advanceTimersByTime(500);
			await sendInput(bridge, ext, connId, sessionId);
			windowOpen(bridge, ext, 1);
			await flush();
			expect(holds).toEqual([2, 4]);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("RelayBridge active tab metadata", () => {
	it("keeps only the newly activated tab active in its window", () => {
		const bridge = new RelayBridge();
		const ext = new FakeExtSocket();
		connect(bridge, ext, [
			tab({ tabId: 1, title: "First", active: true }),
			tab({ tabId: 2, title: "Second" }),
			tab({ tabId: 3, title: "Other window", active: true, windowId: 2 }),
		]);
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 2, title: "Second", active: true }) }),
		);
		expect(bridge.listTargets().map(t => [t.title, t.active])).toEqual([
			["First", "false"],
			["Second", "true"],
			["Other window", "true"],
		]);
	});
});

/** Turn a tab-wide `{ enabled }` switch on or off from one page session, as a client would. */
async function setSwitch(
	bridge: RelayBridge,
	ext: FakeExtSocket,
	connId: number,
	sessionId: string,
	method: string,
	enabled: boolean,
): Promise<void> {
	bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method, params: { enabled } }));
	await flush();
	ack(bridge, ext, "send");
	await flush();
}

/** `enabled` of every `method` command the bridge sent the extension, in order. */
function switchSends(ext: FakeExtSocket, method: string): unknown[] {
	return ext
		.rpcs("send")
		.filter(rpc => rpc.method === method)
		.map(rpc => rpc.params?.enabled);
}

const CHOOSER = "Page.setInterceptFileChooserDialog";
const FOCUS = "Emulation.setFocusEmulationEnabled";

describe("RelayBridge file chooser interception", () => {
	it("keeps interception on while another session on the tab still waits for a chooser", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		// A page's own `waitForFileChooser()` and an upload's chooser session share the tab's one attachment.
		const waiting = await attachPage(bridge, ext, cdp, connId, 1);
		const uploading = await attachPage(bridge, ext, cdp, connId, 1);
		await setSwitch(bridge, ext, connId, waiting, CHOOSER, true);
		await setSwitch(bridge, ext, connId, uploading, CHOOSER, true);
		await setSwitch(bridge, ext, connId, uploading, CHOOSER, false);
		await setSwitch(bridge, ext, connId, waiting, CHOOSER, false);
		expect(switchSends(ext, CHOOSER)).toEqual([true, true, true, false]);
	});

	it("switches interception off when its last owner detaches or disconnects without disabling it", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		// The holder keeps the tab's attachment alive, as the registry connection does.
		const holderCdp = new FakeCdpSocket();
		const holderId = bridge.cdpConnected(holderCdp);
		await attachPage(bridge, ext, holderCdp, holderId, 1);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);

		const detached = await attachPage(bridge, ext, cdp, connId, 1);
		await setSwitch(bridge, ext, connId, detached, CHOOSER, true);
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId: detached } }),
		);
		await flush();
		ack(bridge, ext, "send");
		expect(switchSends(ext, CHOOSER)).toEqual([true, false]);

		const killed = await attachPage(bridge, ext, cdp, connId, 1);
		await setSwitch(bridge, ext, connId, killed, CHOOSER, true);
		bridge.cdpClosed(connId);
		await flush();
		expect(switchSends(ext, CHOOSER)).toEqual([true, false, true, false]);
	});

	/** Send an interception command without answering it; returns its CDP id. */
	function request(bridge: RelayBridge, connId: number, sessionId: string, enabled: boolean): number {
		const id = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id, sessionId, method: "Page.setInterceptFileChooserDialog", params: { enabled } }),
		);
		return id;
	}

	/** Answer the oldest unanswered interception RPC: the extension settles RPCs in any order. */
	async function settleOldest(bridge: RelayBridge, ext: FakeExtSocket, ok: boolean): Promise<void> {
		const rpc = ext.pending("send").find(pending => pending.method === "Page.setInterceptFileChooserDialog");
		if (!rpc) throw new Error("no interception RPC pending");
		ext.markAcked(rpc.id);
		bridge.extMessage(ext, JSON.stringify({ t: "rpcResult", id: rpc.id, ok, error: ok ? undefined : "rpc failed" }));
		await flush();
	}

	it("keeps a later enable when an earlier overlapping enable on the session fails", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const holderCdp = new FakeCdpSocket();
		const holderId = bridge.cdpConnected(holderCdp);
		await attachPage(bridge, ext, holderCdp, holderId, 1);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);

		request(bridge, connId, sessionId, true);
		const later = request(bridge, connId, sessionId, true);
		await flush();
		await settleOldest(bridge, ext, false);
		await settleOldest(bridge, ext, true);
		expect(cdp.messages.find(message => message.id === later)).toMatchObject({ result: {} });
		// The later enable succeeded, so the session still owns interception and its detach must switch it off.
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId } }),
		);
		await flush();
		expect(switchSends(ext, CHOOSER).at(-1)).toBe(false);
	});

	it("keeps interception on for an owner whose disable failed while another owner's disable succeeded", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const first = await attachPage(bridge, ext, cdp, connId, 1);
		const second = await attachPage(bridge, ext, cdp, connId, 1);
		await setSwitch(bridge, ext, connId, first, CHOOSER, true);
		await setSwitch(bridge, ext, connId, second, CHOOSER, true);

		const failed = request(bridge, connId, first, false);
		request(bridge, connId, second, false);
		await flush();
		await settleOldest(bridge, ext, false);
		await settleOldest(bridge, ext, true);
		expect(cdp.messages.find(message => message.id === failed)).toHaveProperty("error");
		// `first` still asks for interception, so the tab must be left intercepting.
		expect(switchSends(ext, CHOOSER).at(-1)).toBe(true);
		await setSwitch(bridge, ext, connId, first, CHOOSER, false);
		expect(switchSends(ext, CHOOSER).at(-1)).toBe(false);
	});
});

describe("RelayBridge focus emulation", () => {
	it("finishes focus reset before detaching a released tab and re-adopting it", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		await setSwitch(bridge, ext, connId, sessionId, FOCUS, true);

		bridge.cdpClosed(connId);
		await flush();
		expect(switchSends(ext, FOCUS)).toEqual([true, false]);
		expect(ext.rpcs("detach")).toEqual([]);

		const next = new FakeCdpSocket();
		const nextConn = bridge.cdpConnected(next);
		const targetsId = ++msgSeq;
		bridge.cdpMessage(nextConn, JSON.stringify({ id: targetsId, method: "Target.getTargets" }));
		expect(next.messages.find(message => message.id === targetsId)).toMatchObject({
			result: { targetInfos: [{ attached: false }] },
		});
		const reattachId = ++msgSeq;
		bridge.cdpMessage(
			nextConn,
			JSON.stringify({
				id: reattachId,
				method: "Target.attachToTarget",
				params: { targetId: `PAGE${ANON}.1`, flatten: true },
			}),
		);
		await flush();
		expect(ext.pending("attach")).toHaveLength(0);

		ack(bridge, ext, "send");
		await flush();
		expect(ext.pending("detach")).toHaveLength(1);
		ack(bridge, ext, "detach");
		await flush();
		expect(ext.pending("attach")).toHaveLength(1);
		ack(bridge, ext, "attach");
		await flush();
		expect(next.sessionFor(reattachId)).toBeDefined();
	});

	it("keeps a tab focus-emulated while any session asks, and ends it when the last client goes away", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		// The long-lived registry connection keeps the debugger attached throughout.
		const registry = new FakeCdpSocket();
		await attachPage(bridge, ext, registry, bridge.cdpConnected(registry), 1);
		const first = new FakeCdpSocket();
		const firstConn = bridge.cdpConnected(first);
		const firstSession = await attachPage(bridge, ext, first, firstConn, 1);
		const second = new FakeCdpSocket();
		const secondConn = bridge.cdpConnected(second);
		const secondSession = await attachPage(bridge, ext, second, secondConn, 1);

		await setSwitch(bridge, ext, firstConn, firstSession, FOCUS, true);
		await setSwitch(bridge, ext, secondConn, secondSession, FOCUS, true);
		bridge.cdpClosed(firstConn);
		await flush();
		expect(switchSends(ext, FOCUS)).toEqual([true, true]);

		// A killed worker never turns it off itself.
		bridge.cdpClosed(secondConn);
		await flush();
		expect(switchSends(ext, FOCUS)).toEqual([true, true, false]);
		expect(ext.rpcs("detach")).toEqual([]);
	});

	it("restores a tab's switches after a service-worker restart drops the attachment", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		await setSwitch(bridge, ext, connId, sessionId, FOCUS, true);

		const restarted = new FakeExtSocket();
		connect(bridge, restarted, [tab({ tabId: 1 })]);
		ack(bridge, restarted, "attach");
		await flush();
		expect(switchSends(restarted, FOCUS)).toEqual([true]);
		expect(switchSends(restarted, CHOOSER)).toEqual([]);
	});

	it("brings a surviving attachment's switches to the live sessions' wishes when the extension reconnects", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const registry = new FakeCdpSocket();
		await attachPage(bridge, ext, registry, bridge.cdpConnected(registry), 1);
		const killed = new FakeCdpSocket();
		const killedConn = bridge.cdpConnected(killed);
		const killedSession = await attachPage(bridge, ext, killed, killedConn, 1);
		const live = new FakeCdpSocket();
		const liveConn = bridge.cdpConnected(live);
		const liveSession = await attachPage(bridge, ext, live, liveConn, 1);
		await setSwitch(bridge, ext, killedConn, killedSession, FOCUS, true);
		await setSwitch(bridge, ext, killedConn, killedSession, CHOOSER, true);
		await setSwitch(bridge, ext, liveConn, liveSession, FOCUS, true);

		// The socket drops but chrome.debugger stays attached; the worker dies meanwhile, so nothing reaches the tab.
		bridge.extClosed(ext);
		bridge.cdpClosed(killedConn);
		await flush();
		const back = new FakeExtSocket();
		connect(bridge, back, [tab({ tabId: 1 })], [1]);
		await flush();
		// Focus emulation is still on and still wanted; only the release that could not be sent is settled.
		expect(switchSends(back, FOCUS)).toEqual([]);
		expect(switchSends(back, CHOOSER)).toEqual([false]);
	});

	it("switches off what a vanished client left on when the relay restarts under a live extension", async () => {
		// A fresh bridge: the extension kept tab 1's attachment, and whatever switches the old relay's clients set.
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })], [1]);
		await flush();
		expect(ext.rpcs("send").map(rpc => [rpc.tabId, rpc.method, rpc.params?.enabled])).toEqual([
			[1, CHOOSER, false],
			[1, FOCUS, false],
		]);
	});

	it("settles a switch whose reply was lost with the extension socket", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		// Chrome may apply the switch, but the socket drops before its reply arrives.
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: FOCUS, params: { enabled: true } }));
		await flush();
		bridge.extClosed(ext);
		await flush();
		const back = new FakeExtSocket();
		connect(bridge, back, [tab({ tabId: 1 })], [1]);
		await flush();
		expect(switchSends(back, FOCUS)).toEqual([false]);
	});
});

describe("RelayBridge foreign extension frames", () => {
	it("lets the extension empty another extension's frames only in a tab a client claimed", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 }), tab({ tabId: 2 })]);
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp, pageId(1));
		const driven = await attachPage(bridge, ext, cdp, connId, 1);
		const other = await attachPage(bridge, ext, cdp, connId, 2);
		for (const sessionId of [driven, other]) {
			bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Page.getFrameTree" }));
		}
		await flush();
		const flags = (tabId: number) =>
			new Set(
				[...ext.rpcs("attach"), ...ext.rpcs("send")]
					.filter(rpc => rpc.tabId === tabId)
					.map(rpc => rpc.clearForeignFrames),
			);
		expect(flags(1)).toEqual(new Set([true]));
		expect(flags(2)).toEqual(new Set([false]));
	});

	it("takes the claim an older omp worker sends on its page session", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		connect(bridge, ext, [tab({ tabId: 1 })]);
		const cdp = new FakeCdpSocket();
		// An older worker connects without `?claim=` and claims the page once it is attached.
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		const claimId = ++msgSeq;
		bridge.cdpMessage(connId, JSON.stringify({ id: claimId, sessionId, method: "OMP.claimTarget" }));
		await flush();
		expect(cdp.messages.find(m => m.id === claimId)).toEqual({ id: claimId, sessionId, result: {} });
		bridge.cdpMessage(connId, JSON.stringify({ id: ++msgSeq, sessionId, method: "Page.getFrameTree" }));
		await flush();
		expect(ext.rpcs("send").map(rpc => [rpc.method, rpc.clearForeignFrames])).toContainEqual([
			"Page.getFrameTree",
			true,
		]);
		expect(ext.rpcs("send").some(rpc => rpc.method === "OMP.claimTarget")).toBeFalse();
	});
});

describe("RelayBridge download paths", () => {
	function hello(bridge: RelayBridge, socket: FakeExtSocket, downloadsProtocol?: number): void {
		bridge.extConnected(socket);
		bridge.extMessage(
			socket,
			JSON.stringify({
				t: "hello",
				userAgent: "test",
				browserVersion: "Chrome/151.0.0.0",
				discardedTabsProtocol: 1,
				downloadsProtocol,
				tabs: [tab({ tabId: 1 })],
				attachedTabIds: [],
			}),
		);
	}

	async function askPath(bridge: RelayBridge, ext: FakeExtSocket): Promise<{ cdp: FakeCdpSocket; id: number }> {
		const cdp = new FakeCdpSocket();
		const connId = bridge.cdpConnected(cdp);
		const sessionId = await attachPage(bridge, ext, cdp, connId, 1);
		const id = ++msgSeq;
		bridge.cdpMessage(
			connId,
			JSON.stringify({ id, sessionId, method: "OMP.downloadPath", params: { guid: "guid-1" } }),
		);
		await flush();
		return { cdp, id };
	}

	it("looks up where Chrome saved a completed download", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		hello(bridge, ext, 1);
		const { cdp, id } = await askPath(bridge, ext);
		expect(ext.pending("findDownload").map(rpc => rpc.guid)).toEqual(["guid-1"]);
		ack(bridge, ext, "findDownload", { filename: "/Users/me/Downloads/r (1).csv", state: "complete" });
		await flush();
		expect(cdp.messages.find(m => m.id === id)).toMatchObject({
			result: { filePath: "/Users/me/Downloads/r (1).csv" },
		});

		// A download Chrome has not finished, or that the extension paired with no item of Chrome's, has no path yet.
		for (const found of [{ filename: "/Users/me/Downloads/r.csv", state: "in_progress" }, null]) {
			const pending = await askPath(bridge, ext);
			ack(bridge, ext, "findDownload", found);
			await flush();
			expect(pending.cdp.messages.find(m => m.id === pending.id)).toMatchObject({
				error: { message: "Chrome has no completed download for this report" },
			});
		}
	});

	it("tells an extension installed before download tracking to update, without asking it", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		hello(bridge, ext);
		const { cdp, id } = await askPath(bridge, ext);
		expect(ext.rpcs("findDownload")).toEqual([]);
		expect(cdp.messages.find(m => m.id === id)).toMatchObject({
			error: { message: expect.stringContaining("run `omp browser-relay install`") },
		});
	});
});

/** Public-wire helpers for the approved forced schedules. Each delivered frame drains separately. */
type HelloMessage = Extract<ExtToRelayMessage, { t: "hello" }>;
type TargetKind = "page" | "tab";
type Disconnect = "close-first" | "replacement";
type PeerIdentity = "named" | "sessionless";

/** {@link helloWith}'s frame with optional fields that frame does not set (count, capability versions). */
function helloFrame(
	tabs: TabSnapshot[],
	attachedTabIds: number[],
	browserSession: string,
	fields: Partial<HelloMessage>,
): string {
	const frame: HelloMessage = {
		t: "hello",
		instanceId: "chrome",
		browserSession,
		userAgent: "test",
		browserVersion: "Chrome/151.0.0.0",
		discardedTabsProtocol: 1,
		tabs,
		attachedTabIds,
		...fields,
	};
	return JSON.stringify(frame);
}

function request(
	bridge: RelayBridge,
	conn: number,
	method: string,
	params?: Record<string, unknown>,
	sessionId?: string,
): number {
	const id = ++msgSeq;
	bridge.cdpMessage(conn, JSON.stringify({ id, method, params, sessionId }));
	return id;
}

function targetId(tabId: number, kind: TargetKind = "page", run = "run-1"): string {
	return `${kind === "page" ? "PAGE" : "TAB"}${instanceCode(run ? `chrome/${run}` : "chrome")}.${tabId}`;
}

function targetNotices(cdp: FakeCdpSocket, targetId: string, method?: string): Array<Record<string, unknown>> {
	return cdp.messages.filter(message => {
		if (method !== undefined && message.method !== method) return false;
		const params = message.params;
		if (!params || typeof params !== "object") return false;
		if ("targetId" in params && params.targetId === targetId) return true;
		if (!("targetInfo" in params)) return false;
		const info = params.targetInfo;
		return info !== null && typeof info === "object" && "targetId" in info && info.targetId === targetId;
	});
}

function session(cdp: FakeCdpSocket, id: number): string {
	const found = cdp.sessionFor(id);
	if (!found) throw new Error(`command ${id} produced no session`);
	return found;
}

function automaticSession(cdp: FakeCdpSocket, tabId: number, run = "run-1"): string {
	const params = targetNotices(cdp, targetId(tabId, "tab", run), "Target.attachedToTarget").at(-1)?.params;
	const sessionId = params && typeof params === "object" && "sessionId" in params ? params.sessionId : undefined;
	if (typeof sessionId !== "string") throw new Error(`tab ${tabId} produced no automatic session`);
	return sessionId;
}

function expectCommandError(cdp: FakeCdpSocket, id: number, message?: string): void {
	const replies = cdp.messages.filter(reply => reply.id === id);
	expect(replies).toHaveLength(1);
	const error = replies[0]!.error as { code?: unknown; message?: unknown } | undefined;
	expect(error?.code).toEqual(expect.any(Number));
	expect(error?.message).toEqual(message ?? expect.any(String));
	expect(replies[0]).not.toHaveProperty("result");
}

async function expectPageUsable(
	bridge: RelayBridge,
	ext: FakeExtSocket,
	cdp: FakeCdpSocket,
	conn: number,
	pageSession: string,
	tabId = 2,
): Promise<void> {
	const id = request(bridge, conn, "Page.enable", undefined, pageSession);
	await flush();
	const sends = ext.pending("send").filter(call => call.tabId === tabId && call.method === "Page.enable");
	expect(sends).toHaveLength(1);
	await answerCapturedRpc(bridge, ext, sends[0]!, { ok: true, result: {} });
	expect(cdp.messages.find(reply => reply.id === id)).toEqual({ id, sessionId: pageSession, result: {} });
}

async function answerSwitches(bridge: RelayBridge, ext: FakeExtSocket): Promise<void> {
	// Two methods can have independently queued tails. Answer each captured frame, not unrelated RPCs.
	for (let pass = 0; pass < 4; pass++) {
		const pending = ext.pending("send").filter(call => call.method === FOCUS || call.method === CHOOSER);
		if (pending.length === 0) return;
		for (const rpc of pending) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
	}
	expect(ext.pending("send").filter(call => call.method === FOCUS || call.method === CHOOSER)).toEqual([]);
}

function expectCreatedBeforeOffer(cdp: FakeCdpSocket, tabId: number, run = "run-1"): void {
	const attached = targetNotices(cdp, targetId(tabId, "tab", run), "Target.attachedToTarget");
	expect(attached).toHaveLength(1);
	for (const kind of ["tab", "page"] as const) {
		const created = targetNotices(cdp, targetId(tabId, kind, run), "Target.targetCreated");
		expect(created).toHaveLength(1);
		expect(cdp.messages.indexOf(created[0]!)).toBeLessThan(cdp.messages.indexOf(attached[0]!));
	}
}

describe("RelayBridge retained-state inventory", () => {
	async function deliverExt(bridge: RelayBridge, socket: FakeExtSocket, frame: ExtToRelayMessage): Promise<void> {
		bridge.extMessage(socket, JSON.stringify(frame));
		await flush();
	}

	async function deliverRpcResult(
		bridge: RelayBridge,
		ext: FakeExtSocket,
		rpc: { id: number },
		reply: Omit<Extract<ExtToRelayMessage, { t: "rpcResult" }>, "t" | "id">,
	): Promise<void> {
		ext.markAcked(rpc.id);
		const frame: ExtToRelayMessage = { t: "rpcResult", id: rpc.id, ...reply };
		await deliverExt(bridge, ext, frame);
	}

	function noticesSince(
		cdp: FakeCdpSocket,
		id: string,
		method: string | undefined,
		since: number,
	): Array<Record<string, unknown>> {
		return targetNotices(cdp, id, method).filter(message => cdp.messages.indexOf(message) >= since);
	}

	function expectCreationPair(
		cdp: FakeCdpSocket,
		tabId: number,
		expected?: Record<string, unknown>,
		count = 1,
		since = 0,
	): void {
		for (const kind of ["tab", "page"] as const) {
			const created = noticesSince(cdp, targetId(tabId, kind), "Target.targetCreated", since);
			expect(created).toHaveLength(count);
			if (expected) {
				expect(created.at(-1)).toMatchObject({ params: { targetInfo: expected } });
			}
		}
	}

	function expectDestructionPair(cdp: FakeCdpSocket, tabId: number, since = 0): void {
		for (const kind of ["page", "tab"] as const) {
			expect(noticesSince(cdp, targetId(tabId, kind), "Target.targetDestroyed", since)).toHaveLength(1);
		}
	}

	function expectNoTargetNotices(cdp: FakeCdpSocket, tabId: number, since = 0): void {
		for (const kind of ["tab", "page"] as const) {
			expect(noticesSince(cdp, targetId(tabId, kind), undefined, since)).toEqual([]);
		}
	}

	async function setupInformedAndOffline(tabs: TabSnapshot[], attachTabIds: number[] = [2]) {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", tabs, [], "run-1");
		await flush();
		const d = new FakeCdpSocket();
		const dConn = bridge.cdpConnected(d);
		await flush();
		request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const pages = new Map<number, string>();
		for (const tabId of attachTabIds) {
			pages.set(tabId, await attachPage(bridge, ext, d, dConn, tabId, "chrome/run-1"));
		}
		bridge.extClosed(ext);
		await flush();
		const c = new FakeCdpSocket();
		const cConn = bridge.cdpConnected(c);
		await flush();
		request(bridge, cConn, "Target.setDiscoverTargets", { discover: true });
		await flush();
		for (const snap of tabs) expectNoTargetNotices(c, snap.tabId);
		const back = new FakeExtSocket();
		bridge.extConnected(back);
		await flush();
		return { bridge, ext, d, dConn, pages, c, cConn, back };
	}

	const LIFECYCLE_METHODS = ["Target.targetCreated", "Target.targetInfoChanged", "Target.targetDestroyed"];
	const CHILD_ATTACH_FRAME: ExtToRelayMessage = {
		t: "cdpEvent",
		tabId: 2,
		method: "Target.attachedToTarget",
		params: {
			sessionId: "CHILD-INV",
			targetInfo: {
				targetId: "CHILD-TARGET-INV",
				type: "iframe",
				title: "",
				url: "https://frame.example/",
				attached: true,
				canAccessOpener: false,
			},
			waitingForDebugger: false,
		},
	};
	const CHILD_EVENT_FRAME: ExtToRelayMessage = {
		t: "cdpEvent",
		tabId: 2,
		sessionId: "CHILD-INV",
		method: "Runtime.consoleAPICalled",
		params: { type: "log", args: [{ type: "string", value: "from-child" }] },
	};
	const CHILD_DETACH_FRAME: ExtToRelayMessage = {
		t: "cdpEvent",
		tabId: 2,
		method: "Target.detachedFromTarget",
		params: { sessionId: "CHILD-INV" },
	};

	// Complete E1-E9 behavioral inventory across reconnect/hello and live replies.
	// Per-client cases include both informed discoverer D and uninformed discoverer C (enabled discovery while
	// offline or hidden). Cases where per-client discovery cannot change the recipient (E1 holder routing,
	// E7 ping, E9 create/group/other) state that explicitly and remain passing guards at S.
	type InventoryCase = {
		event: string;
		predictionAtS: string;
		frames: readonly ExtToRelayMessage[];
		run: () => Promise<void>;
	};

	const e1RootFrame: ExtToRelayMessage = {
		t: "cdpEvent",
		tabId: 2,
		method: "Page.frameNavigated",
		params: { frame: { id: "root" } },
	};
	const e1RuntimeFrame: ExtToRelayMessage = {
		t: "cdpEvent",
		tabId: 2,
		method: "Runtime.executionContextCreated",
		params: { context: { id: 17 } },
	};
	const e3CreateFrame: ExtToRelayMessage = {
		t: "tabCreated",
		tab: tab({ tabId: 3, title: "Created" }),
	};
	const e4UpdateFrame: ExtToRelayMessage = {
		t: "tabUpdated",
		tab: tab({ tabId: 2, title: "Updated" }),
	};
	const e5ActivationFrame: ExtToRelayMessage = {
		t: "tabUpdated",
		tab: tab({ tabId: 2, active: true }),
	};
	const e6RemovalFrame: ExtToRelayMessage = {
		t: "tabRemoved",
		tabId: 2,
	};
	const e7PingFrame: ExtToRelayMessage = { t: "ping" };
	const e2NonCancelFrame: ExtToRelayMessage = {
		t: "detached",
		tabId: 2,
		reason: "replaced_with_devtools",
	};
	const e2CancelFrame: ExtToRelayMessage = {
		t: "detached",
		tabId: 3,
		reason: "canceled_by_user",
	};
	const e2RelayEchoFrame: ExtToRelayMessage = {
		t: "detached",
		tabId: 4,
		reason: "canceled_by_user",
		relayInitiated: true,
	};
	const e8DelayedHelloFrame: ExtToRelayMessage = {
		t: "hello",
		instanceId: "chrome",
		browserSession: "run-1",
		userAgent: "test",
		browserVersion: "Chrome/151.0.0.0",
		discardedTabsProtocol: 1,
		tabs: [tab({ tabId: 1, title: "Snapshot" })],
		attachedTabIds: [],
		tabEventsBeforeSnapshot: 1,
	};

	const events: InventoryCase[] = [
		{
			event: "E1 root debugger event",
			predictionAtS:
				"guard, passes at S: S:1768-1771 routes root cdpEvent only to page-session holders (D receives it; discovering non-holder C receives none).",
			frames: [e1RootFrame],
			run: async () => {
				const { bridge, d, pages, c, back } = await setupInformedAndOffline([tab({ tabId: 2 })]);
				const page = pages.get(2)!;
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				await deliverExt(bridge, back, e1RootFrame);
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				bridge.extMessage(back, helloWith([tab({ tabId: 2 })], [2]));
				await flush();
				expect(d.messages.slice(dStart)).toContainEqual({
					sessionId: page,
					method: "Page.frameNavigated",
					params: { frame: { id: "root" } },
				});
				// Root debugger events reach page-session holders only, never a discovering non-holder.
				expect(c.messages.filter(message => message.method === "Page.frameNavigated")).toEqual([]);
			},
		},
		{
			event: "E1 Runtime event",
			predictionAtS:
				"guard, passes at S: S:1715-1747 routes Runtime events only to page-session holders whose runtimeState is not disabled (D receives it; discovering non-holder C receives none).",
			frames: [e1RuntimeFrame],
			run: async () => {
				const { bridge, d, pages, c, back } = await setupInformedAndOffline([tab({ tabId: 2 })]);
				const page = pages.get(2)!;
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				await deliverExt(bridge, back, e1RuntimeFrame);
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				bridge.extMessage(back, helloWith([tab({ tabId: 2 })], [2]));
				await flush();
				expect(d.messages.slice(dStart)).toContainEqual({
					sessionId: page,
					method: "Runtime.executionContextCreated",
					params: { context: { id: 17 } },
				});
				// Runtime events reach page-session holders only, never a discovering non-holder.
				expect(c.messages.filter(message => message.method === "Runtime.executionContextCreated")).toEqual([]);
			},
		},
		{
			event: "E1 real child event",
			predictionAtS:
				"guard, passes at S: S:1688-1713 and S:1752-1766 route real child attach/event/detach through tab.realSessions and conn.childParents to the armed page-session holder (D) only, not to an unarmed page-session holder/discoverer (C).",
			frames: [CHILD_ATTACH_FRAME, CHILD_EVENT_FRAME, CHILD_DETACH_FRAME],
			run: async () => {
				const bridge = new RelayBridge({});
				const ext = new FakeExtSocket();
				await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
				await flush();
				const d = new FakeCdpSocket();
				const dConn = bridge.cdpConnected(d);
				await flush();
				request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
				await flush();
				const dPage = await attachPage(bridge, ext, d, dConn, 2, "chrome/run-1");
				const armId = request(
					bridge,
					dConn,
					"Target.setAutoAttach",
					{ autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
					dPage,
				);
				await flush();
				const armSend = ext.pending("send").find(rpc => rpc.method === "Target.setAutoAttach");
				expect(armSend).toBeDefined();
				await deliverRpcResult(bridge, ext, armSend!, { ok: true, result: {} });
				expect(d.messages.find(message => message.id === armId)).toMatchObject({ result: {} });
				// Unarmed holder + discoverer C holds a page session on tab 2 without arming child auto-attach.
				const c = new FakeCdpSocket();
				const cConn = bridge.cdpConnected(c);
				await flush();
				request(bridge, cConn, "Target.setDiscoverTargets", { discover: true });
				await flush();
				await attachPage(bridge, ext, c, cConn, 2, "chrome/run-1");
				bridge.extClosed(ext);
				await flush();
				const back = new FakeExtSocket();
				bridge.extConnected(back);
				await flush();
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				for (const frame of [CHILD_ATTACH_FRAME, CHILD_EVENT_FRAME, CHILD_DETACH_FRAME]) {
					await deliverExt(bridge, back, frame);
				}
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				bridge.extMessage(back, helloWith([tab({ tabId: 2 })], [2]));
				await flush();
				const dTail = d.messages.slice(dStart);
				const attachIdx = dTail.findIndex(
					message =>
						message.sessionId === dPage &&
						message.method === "Target.attachedToTarget" &&
						(message.params as { sessionId?: string } | undefined)?.sessionId === "CHILD-INV",
				);
				const eventIdx = dTail.findIndex(
					message => message.sessionId === "CHILD-INV" && message.method === "Runtime.consoleAPICalled",
				);
				const detachIdx = dTail.findIndex(
					message =>
						message.sessionId === dPage &&
						message.method === "Target.detachedFromTarget" &&
						(message.params as { sessionId?: string } | undefined)?.sessionId === "CHILD-INV",
				);
				expect(attachIdx).toBeGreaterThanOrEqual(0);
				expect(eventIdx).toBeGreaterThan(attachIdx);
				expect(detachIdx).toBeGreaterThan(eventIdx);
				expect(
					c.messages
						.slice(cStart)
						.filter(
							message =>
								message.sessionId === "CHILD-INV" ||
								(message.params as { sessionId?: string } | undefined)?.sessionId === "CHILD-INV",
						),
				).toEqual([]);
			},
		},
		{
			event: "E2 debugger detach",
			predictionAtS:
				"fails at S: S:2049-2052 sends Target.targetDestroyed to uninformed C on retraction (tabs 2 and 3) because tab.announced is global, and S:891 sends C no creation pair for surviving relay-echo tab 4.",
			frames: [e2NonCancelFrame, e2CancelFrame, e2RelayEchoFrame],
			run: async () => {
				const initial = [tab({ tabId: 2 }), tab({ tabId: 3 }), tab({ tabId: 4 })];
				const { bridge, d, pages, c, back } = await setupInformedAndOffline(initial, [2, 3]);
				const page2 = pages.get(2)!;
				const page3 = pages.get(3)!;
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				await deliverExt(bridge, back, e2NonCancelFrame);
				await deliverExt(bridge, back, e2CancelFrame);
				await deliverExt(bridge, back, e2RelayEchoFrame);
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				bridge.extMessage(back, helloWith(initial, [2, 3, 4]));
				await flush();
				// Tab 2 (non-cancel): D gets OMP.debuggerDetached, session detach, destruction pair, then one re-announcement
				// creation pair; uninformed C gets no detach/destruction and one creation pair.
				expect(d.messages.slice(dStart)).toContainEqual({
					sessionId: page2,
					method: "OMP.debuggerDetached",
					params: { reason: "replaced_with_devtools" },
				});
				expect(d.messages.slice(dStart)).toContainEqual(
					expect.objectContaining({
						method: "Target.detachedFromTarget",
						params: expect.objectContaining({ sessionId: page2 }),
					}),
				);
				expectDestructionPair(d, 2, dStart);
				expectCreationPair(d, 2, { url: "https://example.com/" }, 1, dStart);
				const dDestroyed2 = noticesSince(d, targetId(2), "Target.targetDestroyed", dStart)[0]!;
				const dCreated2 = noticesSince(d, targetId(2), "Target.targetCreated", dStart)[0]!;
				expect(d.messages.indexOf(dDestroyed2)).toBeLessThan(d.messages.indexOf(dCreated2));
				expect(noticesSince(c, targetId(2), "Target.targetDestroyed", cStart)).toEqual([]);
				expect(noticesSince(c, targetId(2, "tab"), "Target.targetDestroyed", cStart)).toEqual([]);
				expect(c.messages.filter(message => message.method === "OMP.debuggerDetached")).toEqual([]);
				expectCreationPair(c, 2, { url: "https://example.com/" }, 1, cStart);
				// Tab 3 (user cancel): D gets OMP.debuggerDetached, session detach, destruction pair, and NO re-announcement;
				// uninformed C gets zero notices for tab 3; tab 3 is hidden from listTargets.
				expect(d.messages.slice(dStart)).toContainEqual({
					sessionId: page3,
					method: "OMP.debuggerDetached",
					params: { reason: "canceled_by_user" },
				});
				expect(d.messages.slice(dStart)).toContainEqual(
					expect.objectContaining({
						method: "Target.detachedFromTarget",
						params: expect.objectContaining({ sessionId: page3 }),
					}),
				);
				expectDestructionPair(d, 3, dStart);
				expect(noticesSince(d, targetId(3), "Target.targetCreated", dStart)).toEqual([]);
				expect(noticesSince(d, targetId(3, "tab"), "Target.targetCreated", dStart)).toEqual([]);
				expectNoTargetNotices(c, 3, cStart);
				// Tab 4 (relay-initiated echo, even with reason canceled_by_user): no refusal, no OMP.debuggerDetached,
				// no retraction for D; uninformed C gets one creation pair for surviving tab 4.
				expectNoTargetNotices(d, 4, dStart);
				expect(noticesSince(c, targetId(4), "Target.targetDestroyed", cStart)).toEqual([]);
				expectCreationPair(c, 4, { url: "https://example.com/" }, 1, cStart);
				const listed = bridge.listTargets().map(target => target.id);
				expect(listed).toContain(targetId(2));
				expect(listed).toContain(targetId(4));
				expect(listed).not.toContain(targetId(3));
			},
		},
		{
			event: "E3 create",
			predictionAtS:
				"fails at S: both D and C receive Target.targetCreated for new tab 3, but S:891 gates hello catch-up on global !tab.announced so uninformed C never receives Target.targetCreated for surviving tab 2.",
			frames: [e3CreateFrame],
			run: async () => {
				const { bridge, d, c, back } = await setupInformedAndOffline([tab({ tabId: 2 })]);
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				await deliverExt(bridge, back, e3CreateFrame);
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				bridge.extMessage(back, helloWith([tab({ tabId: 2 })], [2]));
				await flush();
				// D assertions preserved: newly created tab 3 arrives once, no duplicate creation of tab 2.
				expect(targetNotices(d, targetId(3), "Target.targetCreated")).toHaveLength(1);
				expect(targetNotices(d, targetId(3, "tab"), "Target.targetCreated")).toHaveLength(1);
				expect(noticesSince(d, targetId(2), "Target.targetCreated", dStart)).toEqual([]);
				expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(3), title: "Created" }));
				// Uninformed C receives creation pairs for both new tab 3 and surviving tab 2, never change before creation.
				expectCreationPair(c, 3, { title: "Created" }, 1, cStart);
				expectCreationPair(c, 2, { title: "Example" }, 1, cStart);
				expect(c.messages.filter(message => message.method === "Target.targetInfoChanged")).toEqual([]);
			},
		},
		{
			event: "E4 update",
			predictionAtS:
				"fails at S: S:1874-1879 sends uninformed C Target.targetInfoChanged without Target.targetCreated, and S:891 skips creation because global tab.announced is true; corrected: D gets change pair, C gets creation pair with title Updated.",
			frames: [e4UpdateFrame],
			run: async () => {
				const { bridge, d, c, back } = await setupInformedAndOffline([tab({ tabId: 2 })]);
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				await deliverExt(bridge, back, e4UpdateFrame);
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				bridge.extMessage(back, helloWith([tab({ tabId: 2 })], [2]));
				await flush();
				// D assertions preserved.
				expect(targetNotices(d, targetId(2), "Target.targetInfoChanged").at(-1)).toMatchObject({
					params: { targetInfo: { title: "Updated", url: "https://example.com/" } },
				});
				expect(targetNotices(d, targetId(2, "tab"), "Target.targetInfoChanged").at(-1)).toMatchObject({
					params: { targetInfo: { title: "Updated", url: "https://example.com/" } },
				});
				expect(noticesSince(d, targetId(2), "Target.targetCreated", dStart)).toEqual([]);
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({ id: targetId(2), title: "Updated", active: "false" }),
				);
				// Uninformed C gets creation pair with final title Updated and zero targetInfoChanged.
				expect(noticesSince(c, targetId(2), "Target.targetInfoChanged", cStart)).toEqual([]);
				expect(noticesSince(c, targetId(2, "tab"), "Target.targetInfoChanged", cStart)).toEqual([]);
				expectCreationPair(c, 2, { title: "Updated", url: "https://example.com/" }, 1, cStart);
			},
		},
		{
			event: "E5 activation",
			predictionAtS:
				"fails at S: S:1874-1879 sends uninformed C Target.targetInfoChanged without Target.targetCreated, and S:891 skips creation because global tab.announced is true; corrected: D gets change pair, C gets creation pairs and listTargets shows tab 2 active and tab 1 inactive.",
			frames: [e5ActivationFrame],
			run: async () => {
				const initial = [tab({ tabId: 1, active: true }), tab({ tabId: 2, active: false })];
				const { bridge, d, c, back } = await setupInformedAndOffline(initial, [2]);
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				await deliverExt(bridge, back, e5ActivationFrame);
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				bridge.extMessage(back, helloWith(initial, [2]));
				await flush();
				// D assertions preserved + same-window deactivation verified on tab 1.
				expect(targetNotices(d, targetId(2), "Target.targetInfoChanged").at(-1)).toMatchObject({
					params: { targetInfo: { title: "Example", url: "https://example.com/" } },
				});
				expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2), active: "true" }));
				expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(1), active: "false" }));
				// Uninformed C gets zero targetInfoChanged and one creation pair for tab 2 (and surviving tab 1).
				expect(noticesSince(c, targetId(2), "Target.targetInfoChanged", cStart)).toEqual([]);
				expect(noticesSince(c, targetId(2, "tab"), "Target.targetInfoChanged", cStart)).toEqual([]);
				expectCreationPair(c, 2, { title: "Example", url: "https://example.com/" }, 1, cStart);
				expectCreationPair(c, 1, { title: "Example", url: "https://example.com/" }, 1, cStart);
			},
		},
		{
			event: "E6 removal",
			predictionAtS:
				"fails at S: S:2049-2052 sends Target.targetDestroyed to uninformed C using global tab.announced; corrected: D gets session detach and destruction pair, uninformed C gets zero notices for tab 2.",
			frames: [e6RemovalFrame],
			run: async () => {
				const { bridge, d, pages, c, back } = await setupInformedAndOffline([tab({ tabId: 2 })]);
				const page = pages.get(2)!;
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				await deliverExt(bridge, back, e6RemovalFrame);
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				bridge.extMessage(back, helloWith([tab({ tabId: 2 })], [2]));
				await flush();
				// D assertions preserved.
				expect(bridge.listTargets()).toEqual([]);
				expectDestructionPair(d, 2, dStart);
				expect(d.messages.slice(dStart)).toContainEqual(
					expect.objectContaining({
						method: "Target.detachedFromTarget",
						params: expect.objectContaining({ sessionId: page }),
					}),
				);
				// Uninformed C was never told of tab 2 and must receive no destruction or other notice.
				expectNoTargetNotices(c, 2, cStart);
			},
		},
		{
			event: "E7 adopted ping",
			// Per-client discovery knowledge cannot matter for ping: S:702-704 replies pong on the adopted socket
			// and touches no tab or CDP client state.
			predictionAtS:
				"guard, passes at S: S:702-704 replies pong on the adopted extension socket with no tab or client lifecycle.",
			frames: [e7PingFrame],
			run: async () => {
				const bridge = new RelayBridge({});
				const ext = new FakeExtSocket();
				await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
				await flush();
				const d = new FakeCdpSocket();
				const conn = bridge.cdpConnected(d);
				await flush();
				request(bridge, conn, "Target.setDiscoverTargets", { discover: true });
				await flush();
				await attachPage(bridge, ext, d, conn, 2, "chrome/run-1");
				bridge.extClosed(ext);
				await flush();
				const back = new FakeExtSocket();
				bridge.extConnected(back);
				await flush();
				const start = d.messages.length;
				bridge.extMessage(back, helloWith([tab({ tabId: 2 })], [2]));
				await flush();
				await deliverExt(bridge, back, e7PingFrame);
				expect(back.messages.at(-1)).toEqual({ t: "pong" });
				const lifecycle = ["Target.targetCreated", "Target.targetDestroyed", "Target.detachedFromTarget"];
				expect(d.messages.slice(start).filter(message => lifecycle.includes(String(message.method)))).toEqual([]);
			},
		},
		{
			event: "E8 delayed hello",
			predictionAtS:
				"fails at S: S:1874-1879 sends uninformed C Target.targetInfoChanged for tab 1 without creation, S:2049-2052 sends C Target.targetDestroyed for omitted tab 2, and S:891 sends C no Target.targetCreated for surviving tab 1.",
			frames: [
				{ t: "tabUpdated", tab: tab({ tabId: 1, title: "Stale Pre-Snapshot" }) },
				{ t: "cdpEvent", tabId: 2, method: "Page.frameNavigated", params: { frame: { id: "before-omit" } } },
				{ t: "tabUpdated", tab: tab({ tabId: 1, title: "Fresh Post-Snapshot" }) },
				e8DelayedHelloFrame,
			],
			run: async () => {
				const initial = [tab({ tabId: 1, title: "Keep" }), tab({ tabId: 2, title: "Drop" })];
				const { bridge, d, pages, c, back } = await setupInformedAndOffline(initial, [2]);
				const page2 = pages.get(2)!;
				const dStart = d.messages.length;
				const cStart = c.messages.length;
				const staleUpdate: ExtToRelayMessage = {
					t: "tabUpdated",
					tab: tab({ tabId: 1, title: "Stale Pre-Snapshot" }),
				};
				const earlyEvent: ExtToRelayMessage = {
					t: "cdpEvent",
					tabId: 2,
					method: "Page.frameNavigated",
					params: { frame: { id: "before-omit" } },
				};
				const freshUpdate: ExtToRelayMessage = {
					t: "tabUpdated",
					tab: tab({ tabId: 1, title: "Fresh Post-Snapshot" }),
				};
				await deliverExt(bridge, back, staleUpdate);
				await deliverExt(bridge, back, earlyEvent);
				await deliverExt(bridge, back, freshUpdate);
				expect(d.messages).toHaveLength(dStart);
				expect(c.messages).toHaveLength(cStart);
				// Delayed counted hello lists tab 1 ("Snapshot"), omits tab 2, and skips the 1 pre-snapshot tab event.
				await deliverExt(bridge, back, e8DelayedHelloFrame);
				// Snapshot order + post-snapshot replay + omission retirement.
				expect(bridge.listTargets()).toEqual([
					expect.objectContaining({ id: targetId(1), title: "Fresh Post-Snapshot" }),
				]);
				// Informed D receives buffered event on omitted tab 2 before session detach and destruction.
				const dTail = d.messages.slice(dStart);
				const eventIdx = dTail.findIndex(
					message => message.sessionId === page2 && message.method === "Page.frameNavigated",
				);
				const detachIdx = dTail.findIndex(
					message =>
						message.method === "Target.detachedFromTarget" &&
						(message.params as { sessionId?: string } | undefined)?.sessionId === page2,
				);
				const destroyIdx = dTail.findIndex(
					message =>
						message.method === "Target.targetDestroyed" &&
						(message.params as { targetId?: string } | undefined)?.targetId === targetId(2),
				);
				expect(eventIdx).toBeGreaterThanOrEqual(0);
				expect(detachIdx).toBeGreaterThan(eventIdx);
				expect(destroyIdx).toBeGreaterThan(eventIdx);
				expectDestructionPair(d, 2, dStart);
				expect(noticesSince(d, targetId(1), "Target.targetInfoChanged", dStart).at(-1)).toMatchObject({
					params: { targetInfo: { title: "Fresh Post-Snapshot" } },
				});
				expect(noticesSince(d, targetId(1), "Target.targetCreated", dStart)).toEqual([]);
				// Uninformed C gets zero notices for omitted tab 2, zero targetInfoChanged for tab 1, and one creation
				// pair for surviving tab 1 with final post-snapshot metadata.
				expectNoTargetNotices(c, 2, cStart);
				expect(noticesSince(c, targetId(1), "Target.targetInfoChanged", cStart)).toEqual([]);
				expect(noticesSince(c, targetId(1, "tab"), "Target.targetInfoChanged", cStart)).toEqual([]);
				expectCreationPair(c, 1, { title: "Fresh Post-Snapshot" }, 1, cStart);
			},
		},
		{
			event: "E9 create reply",
			predictionAtS:
				"guard, passes at S: S:1579-1588 upserts only an unknown tab, refuses an explicitly removed id with one error reply, and replies once with targetId on success (cross-run authority is covered by F6-create-run).",
			frames: [
				{ t: "rpcResult", id: 1, ok: true, result: { tab: tab({ tabId: 3, title: "Unknown Created" }) } },
				{ t: "rpcResult", id: 2, ok: true, result: { tab: tab({ tabId: 4, title: "Stale Create Snapshot" }) } },
				{ t: "rpcResult", id: 3, ok: true, result: { tab: tab({ tabId: 5, title: "Removed Before Reply" }) } },
			],
			run: async () => {
				const bridge = new RelayBridge({});
				const ext = new FakeExtSocket();
				await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 1 })], [], "run-1");
				await flush();
				const d = new FakeCdpSocket();
				const dConn = bridge.cdpConnected(d);
				await flush();
				request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
				await flush();
				const c = new FakeCdpSocket();
				const cConn = bridge.cdpConnected(c);
				await flush();
				request(bridge, cConn, "Target.setDiscoverTargets", { discover: true });
				await flush();
				const creator = new FakeCdpSocket();
				const creatorConn = bridge.cdpConnected(creator);
				await flush();
				// 1. Unknown-id create reply: upserts tab 3, announces creation pair to both D and C, replies targetId.
				const unknownReq = request(bridge, creatorConn, "Target.createTarget", { url: "https://example.com/3" });
				await flush();
				const create3 = ext.pending("createTab")[0]!;
				await deliverRpcResult(bridge, ext, create3, {
					ok: true,
					result: { tab: tab({ tabId: 3, url: "https://example.com/3", title: "Unknown Created" }) },
				});
				expect(creator.messages.filter(message => message.id === unknownReq)).toEqual([
					{ id: unknownReq, result: { targetId: targetId(3) } },
				]);
				expectCreationPair(d, 3, { title: "Unknown Created" });
				expectCreationPair(c, 3, { title: "Unknown Created" });
				// 2. Already-known-id create reply: earlier tabCreated wins (S:1588 unknown-only upsert), no duplicate creation.
				const knownReq = request(bridge, creatorConn, "Target.createTarget", { url: "https://example.com/4" });
				await flush();
				const create4 = ext.pending("createTab")[0]!;
				await deliverExt(bridge, ext, {
					t: "tabCreated",
					tab: tab({ tabId: 4, url: "https://example.com/4", title: "Newer Event Title" }),
				});
				await deliverRpcResult(bridge, ext, create4, {
					ok: true,
					result: { tab: tab({ tabId: 4, url: "https://example.com/4", title: "Stale Create Snapshot" }) },
				});
				expect(creator.messages.filter(message => message.id === knownReq)).toEqual([
					{ id: knownReq, result: { targetId: targetId(4) } },
				]);
				expectCreationPair(d, 4, { title: "Newer Event Title" });
				expectCreationPair(c, 4, { title: "Newer Event Title" });
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({ id: targetId(4), title: "Newer Event Title" }),
				);
				// 3. Explicitly removed-id create reply: refuses with one error reply, does not resurrect, notifies neither D nor C.
				const removedReq = request(bridge, creatorConn, "Target.createTarget", { url: "https://example.com/5" });
				await flush();
				const create5 = ext.pending("createTab")[0]!;
				await deliverExt(bridge, ext, { t: "tabRemoved", tabId: 5 });
				await deliverRpcResult(bridge, ext, create5, {
					ok: true,
					result: { tab: tab({ tabId: 5, url: "https://example.com/5", title: "Removed Before Reply" }) },
				});
				expectCommandError(creator, removedReq);
				expect(bridge.listTargets().map(target => target.id)).not.toContain(targetId(5));
				expectNoTargetNotices(d, 5);
				expectNoTargetNotices(c, 5);
			},
		},
		{
			event: "E9 attach reply",
			predictionAtS:
				"fails at S: initial/helper/hello/create success and refusal pass, but explicit attach refusal (S:1529-1538, V3) fails to retract tab 3 for informed D (and later recovery fails V1 for uninformed discoverer C).",
			frames: [
				{ t: "rpcResult", id: 1, ok: true, result: {} },
				{ t: "rpcResult", id: 2, ok: false, error: "Cannot attach to this target." },
			],
			run: async () => {
				const refusal = "Cannot attach to this target.";
				// Consumer 1 & 2: initial auto-attach and helper auto-attach (success + refusal).
				{
					const bridge = new RelayBridge({});
					const ext = new FakeExtSocket();
					await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 }), tab({ tabId: 3 })], [], "run-1");
					await flush();
					const d = new FakeCdpSocket();
					const dConn = bridge.cdpConnected(d);
					await flush();
					request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
					await flush();
					const auto = new FakeCdpSocket();
					const autoConn = bridge.cdpConnected(auto);
					await flush();
					const autoId = request(bridge, autoConn, "Target.setAutoAttach", {
						autoAttach: true,
						flatten: true,
					});
					await flush();
					const a2 = ext.pending("attach").find(rpc => rpc.tabId === 2)!;
					const a3 = ext.pending("attach").find(rpc => rpc.tabId === 3)!;
					await deliverRpcResult(bridge, ext, a2, { ok: true, result: {} });
					await deliverRpcResult(bridge, ext, a3, { ok: false, error: refusal });
					expect(auto.messages.find(message => message.id === autoId)).toEqual({ id: autoId, result: {} });
					expect(targetNotices(auto, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
					expect(targetNotices(auto, targetId(3, "tab"), "Target.attachedToTarget")).toEqual([]);
					expectDestructionPair(d, 3);
					expect(bridge.listTargets().map(target => target.id)).toEqual([targetId(2)]);
					// Helper auto-attach: tab 4 succeeds, tab 5 is refused and retracted.
					await deliverExt(bridge, ext, { t: "tabCreated", tab: tab({ tabId: 4 }) });
					await deliverRpcResult(
						bridge,
						ext,
						ext.pending("attach").find(rpc => rpc.tabId === 4)!,
						{
							ok: true,
							result: {},
						},
					);
					expect(targetNotices(auto, targetId(4, "tab"), "Target.attachedToTarget")).toHaveLength(1);
					await deliverExt(bridge, ext, { t: "tabCreated", tab: tab({ tabId: 5 }) });
					await deliverRpcResult(
						bridge,
						ext,
						ext.pending("attach").find(rpc => rpc.tabId === 5)!,
						{
							ok: false,
							error: refusal,
						},
					);
					expect(targetNotices(auto, targetId(5, "tab"), "Target.attachedToTarget")).toEqual([]);
					expectDestructionPair(d, 5);
					expect(bridge.listTargets().map(target => target.id)).not.toContain(targetId(5));
				}
				// Consumer 3: hello reattach (success + refusal on direct replacement).
				{
					const bridge = new RelayBridge({});
					const ext = new FakeExtSocket();
					await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 }), tab({ tabId: 3 })], [], "run-1");
					await flush();
					const d = new FakeCdpSocket();
					const dConn = bridge.cdpConnected(d);
					await flush();
					request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
					await flush();
					const page2 = await attachPage(bridge, ext, d, dConn, 2, "chrome/run-1");
					const page3 = await attachPage(bridge, ext, d, dConn, 3, "chrome/run-1");
					const dStart = d.messages.length;
					const back = new FakeExtSocket();
					await connectInstanceEach(bridge, back, "chrome", [tab({ tabId: 2 }), tab({ tabId: 3 })], [], "run-1");
					await flush();
					await deliverRpcResult(
						bridge,
						back,
						back.pending("attach").find(rpc => rpc.tabId === 2)!,
						{
							ok: true,
							result: {},
						},
					);
					await deliverRpcResult(
						bridge,
						back,
						back.pending("attach").find(rpc => rpc.tabId === 3)!,
						{
							ok: false,
							error: refusal,
						},
					);
					expect(d.messages.slice(dStart)).toContainEqual({
						sessionId: page3,
						method: "OMP.debuggerDetached",
						params: { reason: "reattach_failed" },
					});
					expectDestructionPair(d, 3, dStart);
					expect(
						d.messages
							.slice(dStart)
							.filter(message => message.sessionId === page2 && message.method === "OMP.debuggerDetached"),
					).toEqual([]);
					await expectPageUsable(bridge, back, d, dConn, page2, 2);
				}
				// Consumer 4: create attach (success + refusal).
				{
					const bridge = new RelayBridge({});
					const ext = new FakeExtSocket();
					await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 1 })], [], "run-1");
					await flush();
					const x = new FakeCdpSocket();
					const xConn = bridge.cdpConnected(x);
					await flush();
					request(bridge, xConn, "Target.setAutoAttach", { autoAttach: true, flatten: true });
					await flush();
					await deliverRpcResult(
						bridge,
						ext,
						ext.pending("attach").find(rpc => rpc.tabId === 1)!,
						{
							ok: true,
							result: {},
						},
					);
					const okId = request(bridge, xConn, "Target.createTarget", { url: "https://example.com/ok" });
					await flush();
					await deliverRpcResult(bridge, ext, ext.pending("createTab")[0]!, {
						ok: true,
						result: { tab: tab({ tabId: 6, url: "https://example.com/ok" }) },
					});
					await deliverRpcResult(
						bridge,
						ext,
						ext.pending("attach").find(rpc => rpc.tabId === 6)!,
						{
							ok: true,
							result: {},
						},
					);
					expect(x.messages.filter(message => message.id === okId)).toEqual([
						{ id: okId, result: { targetId: targetId(6) } },
					]);
					expect(targetNotices(x, targetId(6, "tab"), "Target.attachedToTarget")).toHaveLength(1);
					const failId = request(bridge, xConn, "Target.createTarget", { url: "https://example.com/refused" });
					await flush();
					await deliverRpcResult(bridge, ext, ext.pending("createTab")[0]!, {
						ok: true,
						result: { tab: tab({ tabId: 7, url: "https://example.com/refused" }) },
					});
					await deliverRpcResult(
						bridge,
						ext,
						ext.pending("attach").find(rpc => rpc.tabId === 7)!,
						{
							ok: false,
							error: refusal,
						},
					);
					await deliverRpcResult(
						bridge,
						ext,
						ext.pending("removeTab").find(rpc => rpc.tabId === 7)!,
						{
							ok: true,
							result: {},
						},
					);
					expectCommandError(x, failId);
					expect(targetNotices(x, targetId(7, "tab"), "Target.attachedToTarget")).toEqual([]);
					expect(bridge.listTargets().map(target => target.id)).not.toContain(targetId(7));
				}
				// Consumer 5: explicit attach (success + refusal with informed D and uninformed discoverer C).
				{
					const bridge = new RelayBridge({});
					const ext = new FakeExtSocket();
					await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 }), tab({ tabId: 3 })], [], "run-1");
					await flush();
					const d = new FakeCdpSocket();
					const dConn = bridge.cdpConnected(d);
					await flush();
					request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
					await flush();
					const nonDiscovering = new FakeCdpSocket();
					bridge.cdpConnected(nonDiscovering);
					await flush();
					const x = new FakeCdpSocket();
					const xConn = bridge.cdpConnected(x);
					await flush();
					const okId = request(bridge, xConn, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
					await flush();
					await deliverRpcResult(
						bridge,
						ext,
						ext.pending("attach").find(rpc => rpc.tabId === 2)!,
						{
							ok: true,
							result: {},
						},
					);
					const page2 = session(x, okId);
					await expectPageUsable(bridge, ext, x, xConn, page2, 2);
					const failId = request(bridge, xConn, "Target.attachToTarget", { targetId: targetId(3), flatten: true });
					await flush();
					await deliverRpcResult(
						bridge,
						ext,
						ext.pending("attach").find(rpc => rpc.tabId === 3)!,
						{
							ok: false,
							error: refusal,
						},
					);
					expectCommandError(x, failId);
					expect(bridge.listTargets().map(target => target.id)).not.toContain(targetId(3));
					expect(nonDiscovering.messages).toEqual([]);
					// Informed D must receive retraction of explicitly refused tab 3 (V3).
					expectDestructionPair(d, 3);
					// Uninformed discoverer C connects while tab 3 is refused, then tab 3 navigates to an allowed URL (V1).
					const c = new FakeCdpSocket();
					const cConn = bridge.cdpConnected(c);
					await flush();
					request(bridge, cConn, "Target.setDiscoverTargets", { discover: true });
					await flush();
					expectNoTargetNotices(c, 3);
					const dAfterRefusal = d.messages.length;
					const cAfterRefusal = c.messages.length;
					await deliverExt(bridge, ext, {
						t: "tabUpdated",
						tab: tab({ tabId: 3, url: "https://example.com/unblocked" }),
					});
					expect(noticesSince(c, targetId(3), "Target.targetInfoChanged", cAfterRefusal)).toEqual([]);
					expectCreationPair(c, 3, { url: "https://example.com/unblocked" }, 1, cAfterRefusal);
					expectCreationPair(d, 3, { url: "https://example.com/unblocked" }, 1, dAfterRefusal);
				}
			},
		},
		{
			event: "E9 group reply",
			// Group replies update tab.grouped/ompGroupId/groupOptOut and emit no discovery lifecycle notices,
			// so per-client discovery knowledge does not alter group-reply recipients.
			predictionAtS:
				"guard, passes at S: S:1985-2009 sets grouped/ompGroupId when the reply precedes its own update and preserves user opt-out when a conflicting group update precedes the reply, emitting no target lifecycle notices.",
			frames: [
				{ t: "rpcResult", id: 1, ok: true, result: { grouped: { "1": 42 } } },
				{ t: "rpcResult", id: 2, ok: true, result: { grouped: { "2": 43 } } },
			],
			run: async () => {
				const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
				const ext = new FakeExtSocket();
				await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 1 }), tab({ tabId: 2 })], [], "run-1");
				await flush();
				const d = new FakeCdpSocket();
				const dConn = bridge.cdpConnected(d);
				await flush();
				request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
				await flush();
				// 1. Answer arrives before its own groupId update -> sets grouped/ompGroupId, so later opt-out is honored.
				const w1 = new FakeCdpSocket();
				const w1Conn = bridge.cdpConnected(w1, targetId(1));
				await flush();
				await attachPage(bridge, ext, w1, w1Conn, 1, "chrome/run-1");
				const dBeforeGroup1 = d.messages.length;
				const group1 = ext.pending("group")[0]!;
				expect(group1.tabIds).toEqual([1]);
				await deliverRpcResult(bridge, ext, group1, { ok: true, result: { grouped: { "1": 42 } } });
				expect(
					d.messages.slice(dBeforeGroup1).filter(message => LIFECYCLE_METHODS.includes(String(message.method))),
				).toEqual([]);
				await deliverExt(bridge, ext, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: 42 }) });
				await deliverExt(bridge, ext, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: -1 }) });
				bridge.extClosed(ext);
				await flush();
				const next = new FakeExtSocket();
				await connectInstanceEach(bridge, next, "chrome", [tab({ tabId: 1 }), tab({ tabId: 2 })], [1], "run-1");
				await flush();
				expect(next.rpcs("group")).toEqual([]);
				// 2. Newer conflicting update arrives before group answer -> opt-out wins across reconnect.
				const w2 = new FakeCdpSocket();
				const w2Conn = bridge.cdpConnected(w2, targetId(2));
				await flush();
				await attachPage(bridge, next, w2, w2Conn, 2, "chrome/run-1");
				const group2 = next.pending("group")[0]!;
				expect(group2.tabIds).toEqual([2]);
				await deliverExt(bridge, next, { t: "tabUpdated", tab: tab({ tabId: 2, groupId: 43 }) });
				await deliverExt(bridge, next, { t: "tabUpdated", tab: tab({ tabId: 2, groupId: -1 }) });
				const dBeforeGroup2 = d.messages.length;
				await deliverRpcResult(bridge, next, group2, { ok: true, result: { grouped: { "2": 43 } } });
				expect(
					d.messages.slice(dBeforeGroup2).filter(message => LIFECYCLE_METHODS.includes(String(message.method))),
				).toEqual([]);
				bridge.extClosed(next);
				await flush();
				const reconnected = new FakeExtSocket();
				await connectInstanceEach(
					bridge,
					reconnected,
					"chrome",
					[tab({ tabId: 1 }), tab({ tabId: 2 })],
					[1, 2],
					"run-1",
				);
				await flush();
				expect(reconnected.rpcs("group")).toEqual([]);
			},
		},
		{
			event: "E9 other replies",
			// detach, removeTab, activateTab, send, findDownload and ungroup replies carry no tab snapshot and emit
			// no discovery notices, so per-client discovery knowledge does not change their behavior.
			predictionAtS:
				"guard, passes at S: S:670-686, S:1331-1334, S:1620-1635, S:1943-1947, S:2107 and S:2347-2365 deliver one reply to the original pending caller and emit no target lifecycle notices.",
			frames: [
				{ t: "rpcResult", id: 1, ok: true, result: { currentIndex: 0 } },
				{ t: "rpcResult", id: 2, ok: true, result: { filename: "/downloads/inv.csv", state: "complete" } },
				{ t: "rpcResult", id: 3, ok: true, result: {} },
				{ t: "rpcResult", id: 4, ok: true, result: {} },
				{ t: "rpcResult", id: 5, ok: true, result: {} },
				{ t: "rpcResult", id: 6, ok: true, result: {} },
			],
			run: async () => {
				const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
				const ext = new FakeExtSocket();
				bridge.extConnected(ext);
				await flush();
				bridge.extMessage(ext, helloFrame([tab({ tabId: 2 })], [], "run-1", { downloadsProtocol: 1 }));
				await flush();
				const d = new FakeCdpSocket();
				const dConn = bridge.cdpConnected(d);
				await flush();
				request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
				await flush();
				const caller = new FakeCdpSocket();
				const callerConn = bridge.cdpConnected(caller, targetId(2));
				await flush();
				const page = await attachPage(bridge, ext, caller, callerConn, 2, "chrome/run-1");
				await deliverRpcResult(bridge, ext, ext.pending("group")[0]!, {
					ok: true,
					result: { grouped: { "2": 42 } },
				});
				const dLifecycleStart = d.messages.length;
				// 1. send
				const sendId = request(bridge, callerConn, "Page.getNavigationHistory", undefined, page);
				await flush();
				await deliverRpcResult(bridge, ext, ext.pending("send")[0]!, { ok: true, result: { currentIndex: 0 } });
				expect(caller.messages.filter(message => message.id === sendId)).toEqual([
					{ id: sendId, sessionId: page, result: { currentIndex: 0 } },
				]);
				// 2. findDownload
				const dlId = request(bridge, callerConn, "OMP.downloadPath", { guid: "inv-dl-1" }, page);
				await flush();
				await deliverRpcResult(bridge, ext, ext.pending("findDownload")[0]!, {
					ok: true,
					result: { filename: "/downloads/inv.csv", state: "complete" },
				});
				expect(caller.messages.filter(message => message.id === dlId)).toEqual([
					{ id: dlId, sessionId: page, result: { filePath: "/downloads/inv.csv" } },
				]);
				// 3. activateTab
				const activateId = request(bridge, callerConn, "Target.activateTarget", { targetId: targetId(2) });
				await flush();
				await deliverRpcResult(bridge, ext, ext.pending("activateTab")[0]!, { ok: true, result: {} });
				expect(caller.messages.filter(message => message.id === activateId)).toEqual([
					{ id: activateId, result: {} },
				]);
				// 4. detach (releasing last session triggers detach RPC; its reply emits no target lifecycle)
				const detachCmd = request(bridge, callerConn, "Target.detachFromTarget", { sessionId: page });
				await flush();
				expect(caller.messages.filter(message => message.id === detachCmd)).toEqual([
					{ id: detachCmd, result: {} },
				]);
				const detachRpc = ext.pending("detach")[0]!;
				expect(detachRpc.tabId).toBe(2);
				await deliverRpcResult(bridge, ext, detachRpc, { ok: true, result: {} });
				// 5. ungroup (closing claimant triggers ungroup RPC; its reply emits no target lifecycle)
				bridge.cdpClosed(callerConn);
				await flush();
				const ungroupRpc = ext.pending("ungroup")[0]!;
				expect(ungroupRpc.tabIds).toEqual([2]);
				await deliverRpcResult(bridge, ext, ungroupRpc, { ok: true, result: {} });
				// 6. removeTab (Target.closeTarget reply carries no tab snapshot; tab lifecycle waits for tabRemoved)
				const closer = new FakeCdpSocket();
				const closerConn = bridge.cdpConnected(closer);
				await flush();
				const closeId = request(bridge, closerConn, "Target.closeTarget", {
					targetId: targetId(2),
				});
				await flush();
				const removeRpc = ext.pending("removeTab")[0]!;
				expect(removeRpc.tabId).toBe(2);
				await deliverRpcResult(bridge, ext, removeRpc, { ok: true, result: {} });
				expect(closer.messages.filter(message => message.id === closeId)).toEqual([
					{ id: closeId, result: { success: true } },
				]);
				// None of the six replies emitted any target lifecycle notification.
				expect(
					d.messages.slice(dLifecycleStart).filter(message => LIFECYCLE_METHODS.includes(String(message.method))),
				).toEqual([]);
				expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
			},
		},
	];
	it.each(events)(
		"retained extension state reaches its intended recipients across hello ($event)",
		async ({ run }) => {
			await run();
		},
	);

	// Per-connection visibility transitions across live and replayed restricted/discarded hiding and restoration.
	const visibility: Array<{ path: "live" | "replay"; hidden: "restricted" | "discarded" }> = [
		{ path: "live", hidden: "restricted" },
		{ path: "replay", hidden: "restricted" },
		{ path: "live", hidden: "discarded" },
		{ path: "replay", hidden: "discarded" },
	];
	it.each(visibility)(
		"retained target visibility reaches each connection ($path, $hidden)",
		async ({ path, hidden }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dc = bridge.cdpConnected(d);
			await flush();
			request(bridge, dc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			const holder = new FakeCdpSocket();
			const hc = bridge.cdpConnected(holder);
			await flush();
			const page = await attachPage(bridge, ext, holder, hc, 2, "chrome/run-1");
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			const hiddenTab = {
				...current,
				...(hidden === "restricted" ? { url: "chrome://settings/" } : { discarded: true }),
			};
			let socket = ext;
			if (path === "replay") {
				bridge.extClosed(ext);
				await flush();
				socket = new FakeExtSocket();
				bridge.extConnected(socket);
				await flush();
				bridge.extMessage(socket, JSON.stringify({ t: "tabUpdated", tab: hiddenTab }));
				await flush();
				bridge.extMessage(socket, helloWith([current], [2]));
				await flush();
			} else {
				bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: hiddenTab }));
				await flush();
			}
			expect(targetNotices(d, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
			expect(holder.messages).toContainEqual(
				expect.objectContaining({
					method: "Target.detachedFromTarget",
					params: expect.objectContaining({ sessionId: page }),
				}),
			);
			expect(targetNotices(c, targetId(2))).toEqual([]);
			for (const rpc of socket.pending("detach"))
				await answerCapturedRpc(bridge, socket, rpc, { ok: true, result: {} });
			request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			bridge.extMessage(
				socket,
				JSON.stringify({ t: "tabUpdated", tab: { ...current, url: "https://example.com/restored" } }),
			);
			await flush();
			for (const rpc of socket.pending("attach"))
				await answerCapturedRpc(bridge, socket, rpc, { ok: true, result: {} });
			expect(targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
			expect(targetNotices(c, targetId(2), "Target.targetCreated")).toEqual([]);
		},
	);
});

describe("RelayBridge complete visibility and attach contracts", () => {
	it("restores a retained page attachment and its wanted switches after close-first reconnect", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		const d = new FakeCdpSocket();
		const conn = bridge.cdpConnected(d);
		await flush();
		request(bridge, conn, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const page = await attachPage(bridge, ext, d, conn, 2, "chrome/run-1");
		await setSwitch(bridge, ext, conn, page, FOCUS, true);
		expect(ext.pending("attach")).toEqual([]);
		const sessions = d.attachedSessions();
		const start = d.messages.length;
		bridge.extClosed(ext);
		await flush();
		const back = new FakeExtSocket();
		await connectInstanceEach(bridge, back, "chrome", [current], [], "run-1");
		await flush();
		const attaches = back.pending("attach");
		expect(attaches.map(rpc => rpc.tabId)).toEqual([2]);
		await answerCapturedRpc(bridge, back, attaches[0]!, { ok: true, result: {} });
		expect(switchSends(back, FOCUS)).toEqual([true]);
		await answerSwitches(bridge, back);
		expect(d.attachedSessions()).toEqual(sessions);
		expect(
			d.messages
				.slice(start)
				.filter(
					message => message.method === "Target.targetCreated" || message.method === "Target.attachedToTarget",
				),
		).toEqual([]);
		expectNoRetirementSince(d, start);
		await expectPageUsable(bridge, back, d, conn, page);
	});

	it.each([{ change: "metadata" }, { change: "attached-only" }] as const)(
		"updates informed targets from a reconnect snapshot without replayed updates ($change)",
		async ({ change }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const original = tab({ tabId: 2, title: "Original" });
			await connectInstanceEach(bridge, ext, "chrome", [original], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const conn = bridge.cdpConnected(d);
			await flush();
			request(bridge, conn, "Target.setDiscoverTargets", { discover: true });
			await flush();
			// The attached-only case has no relay attach before the snapshot, so D's delivered `attached` stays false
			// whatever a corrected attach path reports; only the snapshot's probe can change it.
			const page = change === "metadata" ? await attachPage(bridge, ext, d, conn, 2, "chrome/run-1") : undefined;
			const held = d.attachedSessions();
			const creations = d.messages.filter(message => message.method === "Target.targetCreated");
			const start = d.messages.length;
			bridge.extClosed(ext);
			await flush();
			const current =
				change === "metadata" ? { ...original, url: "https://example.com/new", title: "New" } : original;
			const back = new FakeExtSocket();
			await connectInstanceEach(bridge, back, "chrome", [current], [2], "run-1");
			await flush();
			for (const kind of ["tab", "page"] as const) {
				const changes = targetNotices(d, targetId(2, kind), "Target.targetInfoChanged").filter(
					message => d.messages.indexOf(message) >= start,
				);
				expect(changes).toHaveLength(1);
				expect(changes[0]).toMatchObject({
					params: { targetInfo: { url: current.url, title: current.title, attached: true } },
				});
			}
			expect(d.messages.filter(message => message.method === "Target.targetCreated")).toEqual(creations);
			expect(d.attachedSessions()).toEqual(held);
			expectNoRetirementSince(d, start);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({ id: targetId(2), url: current.url, title: current.title }),
			);
			await answerSwitches(bridge, back);
			if (page) await expectPageUsable(bridge, back, d, conn, page);
			const repeated = d.messages.length;
			bridge.extMessage(back, helloWith([current], [2]));
			await flush();
			expect(d.messages.slice(repeated)).toEqual([]);
		},
	);

	const removalCases: Array<{ recovery: "tabUpdated" | "hello"; identity: PeerIdentity }> = [
		{ recovery: "tabUpdated", identity: "named" },
		{ recovery: "hello", identity: "named" },
		{ recovery: "tabUpdated", identity: "sessionless" },
		{ recovery: "hello", identity: "sessionless" },
	];
	it.each(removalCases)(
		"keeps explicit removal authority when a counted hello supersedes the removal event ($recovery, $identity)",
		async ({ recovery, identity }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const run = identity === "named" ? "run-1" : "";
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], run);
			await flush();
			const d = new FakeCdpSocket();
			const conn = bridge.cdpConnected(d);
			await flush();
			request(bridge, conn, "Target.setDiscoverTargets", { discover: true });
			await flush();
			const page = await attachPage(bridge, ext, d, conn, 2, run ? "chrome/run-1" : "chrome");
			bridge.extClosed(ext);
			await flush();
			const back = new FakeExtSocket();
			bridge.extConnected(back);
			await flush();
			const event: ExtToRelayMessage = {
				t: "cdpEvent",
				tabId: 2,
				method: "Page.frameNavigated",
				params: { frame: { id: "before-removal" } },
			};
			bridge.extMessage(back, JSON.stringify(event));
			await flush();
			bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
			await flush();
			bridge.extMessage(back, helloFrame([], [], run, { tabEventsBeforeSnapshot: 1 }));
			await flush();
			const delivered = d.messages.find(message => message.method === event.method);
			expect(delivered).toEqual({ sessionId: page, method: event.method, params: event.params });
			const destroyed = targetNotices(d, targetId(2, "page", run), "Target.targetDestroyed");
			expect(destroyed).toHaveLength(1);
			expect(d.messages.indexOf(delivered!)).toBeLessThan(d.messages.indexOf(destroyed[0]!));
			const start = d.messages.length;
			if (recovery === "hello") bridge.extMessage(back, helloWith([current], [2], run));
			else bridge.extMessage(back, JSON.stringify({ t: "tabUpdated", tab: current }));
			await flush();
			expect(bridge.listTargets()).toEqual([]);
			expect(d.messages.slice(start)).toEqual([]);
			expect(back.rpcs("attach")).toEqual([]);
			const reused = identity === "named" ? back : new FakeExtSocket();
			const nextRun = identity === "named" ? "run-2" : "";
			if (reused !== back) bridge.extConnected(reused);
			await flush();
			bridge.extMessage(reused, helloWith([current], [], nextRun));
			await flush();
			expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2, "page", nextRun) }));
			const fresh = await attachPage(bridge, reused, d, conn, 2, nextRun ? "chrome/run-2" : "chrome");
			await expectPageUsable(bridge, reused, d, conn, fresh);
		},
	);

	it("retires a counted-prefix removed id even when the stale snapshot lists it", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		const d = new FakeCdpSocket();
		const conn = bridge.cdpConnected(d);
		await flush();
		request(bridge, conn, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const page = await attachPage(bridge, ext, d, conn, 2, "chrome/run-1");
		bridge.extClosed(ext);
		await flush();
		const back = new FakeExtSocket();
		bridge.extConnected(back);
		await flush();
		bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
		await flush();
		bridge.extMessage(
			back,
			JSON.stringify({
				t: "cdpEvent",
				tabId: 2,
				method: "Page.frameNavigated",
				params: { frame: { id: "retained" } },
			}),
		);
		await flush();
		bridge.extMessage(back, helloFrame([current], [2], "run-1", { tabEventsBeforeSnapshot: 1 }));
		await flush();
		expect(bridge.listTargets()).toEqual([]);
		const delivered = d.messages.findIndex(
			message => message.sessionId === page && message.method === "Page.frameNavigated",
		);
		const retired = d.messages.findIndex(message => message.method === "Target.detachedFromTarget");
		expect(delivered).toBeGreaterThanOrEqual(0);
		expect(delivered).toBeLessThan(retired);
		bridge.extMessage(back, JSON.stringify({ t: "tabUpdated", tab: current }));
		await flush();
		bridge.extMessage(back, helloWith([current], [2]));
		await flush();
		expect(bridge.listTargets()).toEqual([]);
		expect(back.rpcs("attach")).toEqual([]);
		bridge.extMessage(back, helloWith([current], [], "run-2"));
		await flush();
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2, "page", "run-2") }));
	});

	it("errors once when a created tab is removed while its attachment answer is pending", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const conn = bridge.cdpConnected(c);
		await flush();
		request(bridge, conn, "Target.setDiscoverTargets", { discover: true });
		await flush();
		request(bridge, conn, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		const createId = request(bridge, conn, "Target.createTarget", { url: "https://example.com/created" });
		await flush();
		const create = ext.pending("createTab")[0]!;
		await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: tab({ tabId: 2 }) } });
		const attach = ext.pending("attach")[0]!;
		bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
		await flush();
		const start = c.messages.length;
		await answerCapturedRpc(bridge, ext, attach, { ok: true, result: {} });
		expectCommandError(c, createId);
		expect(bridge.listTargets()).toEqual([]);
		expect(c.messages.slice(start).filter(message => message.method === "Target.attachedToTarget")).toEqual([]);
		expect(ext.rpcs("removeTab")).toEqual([]);
		expect(ext.rpcs("detach")).toEqual([]);
	});

	it("creates a newly eligible live target for clients that discovered it while refused", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const edge = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		await connectInstanceEach(bridge, edge, "edge", [tab({ tabId: 1 })]);
		await flush();
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		const failed = request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, {
			ok: false,
			error: "Cannot attach to this target.",
		});
		expectCommandError(x, failed);
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		for (const rpc of edge.pending("attach")) await answerCapturedRpc(bridge, edge, rpc, { ok: true, result: {} });
		const other = [...edge.messages];
		expect(targetNotices(c, targetId(2))).toEqual([]);
		const currentUrl = "https://example.com/allowed";
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, url: currentUrl } }));
		await flush();
		for (const rpc of ext.pending("attach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		expectCreatedBeforeOffer(c, 2);
		const created = targetNotices(c, targetId(2), "Target.targetCreated");
		for (const change of targetNotices(c, targetId(2), "Target.targetInfoChanged")) {
			expect(c.messages.indexOf(change)).toBeGreaterThan(c.messages.indexOf(created[0]!));
		}
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2), url: currentUrl }));
		expect(edge.messages).toEqual(other);
	});

	const hiddenSnapshots: Array<{ disconnect: Disconnect; cause: "restricted" | "protocol" }> = [
		{ disconnect: "close-first", cause: "restricted" },
		{ disconnect: "replacement", cause: "restricted" },
		{ disconnect: "close-first", cause: "protocol" },
		{ disconnect: "replacement", cause: "protocol" },
	];
	it.each(hiddenSnapshots)(
		"retires a known survivor made ineligible by hello ($disconnect, $cause)",
		async ({ disconnect, cause }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dc = bridge.cdpConnected(d);
			await flush();
			request(bridge, dc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, dc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, { ok: true, result: {} });
			const page = await attachPage(bridge, ext, d, dc, 2, "chrome/run-1");
			const arm = request(bridge, dc, "Target.setAutoAttach", { autoAttach: true, flatten: true }, page);
			await flush();
			await answerCapturedRpc(bridge, ext, ext.pending("send")[0]!, { ok: true, result: {} });
			expect(d.messages.find(message => message.id === arm)).toHaveProperty("result");
			bridge.extMessage(
				ext,
				JSON.stringify({
					t: "cdpEvent",
					tabId: 2,
					method: "Target.attachedToTarget",
					params: { sessionId: "CHILD1", targetInfo: { targetId: "FRAME1", type: "iframe" } },
				}),
			);
			await flush();
			const holder = new FakeCdpSocket();
			const hc = bridge.cdpConnected(holder);
			await flush();
			const hp = await attachPage(bridge, ext, holder, hc, 2, "chrome/run-1");
			const c = new FakeCdpSocket();
			if (disconnect === "close-first") {
				bridge.extClosed(ext);
				await flush();
				const cc = bridge.cdpConnected(c);
				await flush();
				request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
				await flush();
				request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
				await flush();
			}
			const start = d.messages.length;
			const back = new FakeExtSocket();
			bridge.extConnected(back);
			await flush();
			bridge.extMessage(
				back,
				JSON.stringify({
					t: "cdpEvent",
					tabId: 2,
					sessionId: "CHILD1",
					method: "Page.frameNavigated",
					params: { frame: { id: "before-hidden" } },
				}),
			);
			await flush();
			const hidden = cause === "restricted" ? { ...current, url: "chrome://settings/" } : current;
			bridge.extMessage(
				back,
				helloFrame([hidden], [], "run-1", { discardedTabsProtocol: cause === "protocol" ? 0 : 1 }),
			);
			await flush();
			const tail = d.messages.slice(start);
			const event = tail.findIndex(
				message => message.sessionId === "CHILD1" && message.method === "Page.frameNavigated",
			);
			const childRetired = tail.findIndex(message => {
				const params = message.params;
				return (
					message.method === "Target.detachedFromTarget" &&
					params !== null &&
					typeof params === "object" &&
					"sessionId" in params &&
					params.sessionId === "CHILD1"
				);
			});
			expect(event).toBeGreaterThanOrEqual(0);
			expect(event).toBeLessThan(childRetired);
			expect(tail.filter(message => message.method === "OMP.debuggerDetached")).toEqual([]);
			expect(targetNotices(d, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
			expect(targetNotices(d, targetId(2, "tab"), "Target.targetDestroyed")).toHaveLength(1);
			expect(holder.messages).toContainEqual(
				expect.objectContaining({
					method: "Target.detachedFromTarget",
					params: expect.objectContaining({ sessionId: hp }),
				}),
			);
			if (disconnect === "close-first") expect(targetNotices(c, targetId(2))).toEqual([]);
			expect(back.rpcs("attach")).toEqual([]);
			expect(bridge.listTargets()).toEqual([]);
			bridge.extMessage(back, helloWith([current]));
			await flush();
			for (const rpc of back.pending("attach")) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			if (disconnect === "close-first") expectCreatedBeforeOffer(c, 2);
			const fresh = await attachPage(bridge, back, holder, hc, 2, "chrome/run-1");
			await expectPageUsable(bridge, back, holder, hc, fresh);
		},
	);

	it("retires an explicitly refused current target only for clients that knew it", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
		await flush();
		const d = new FakeCdpSocket();
		const dConn = bridge.cdpConnected(d);
		await flush();
		request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const c = new FakeCdpSocket();
		bridge.cdpConnected(c);
		await flush();
		const x = new FakeCdpSocket();
		const xConn = bridge.cdpConnected(x);
		await flush();
		const id = request(bridge, xConn, "Target.attachToTarget", {
			targetId: targetId(2),
			flatten: true,
		});
		await flush();
		await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, {
			ok: false,
			error: "Cannot attach to this target.",
		});
		expect(targetNotices(d, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
		expect(targetNotices(d, targetId(2, "tab"), "Target.targetDestroyed")).toHaveLength(1);
		expectCommandError(x, id);
		expect(c.messages).toEqual([]);
		expect(bridge.listTargets()).toEqual([]);
		expect(targetNotices(d, targetId(2), "Target.targetCreated")).toHaveLength(1);
	});

	it("releases a hello-adopted attachment with no client when its target becomes restricted", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [2], "run-1");
		await flush();
		await answerSwitches(bridge, ext);
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 2, url: "chrome://settings/" }) }));
		await flush();
		expect(ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
		await answerCapturedRpc(bridge, ext, ext.pending("detach")[0]!, { ok: true, result: {} });
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		expect(c.messages.filter(message => message.method)).toEqual([]);
		expect(bridge.listTargets()).toEqual([]);
	});
});

describe("RelayBridge visibility consumers and offers", () => {
	it.each([{ history: "discovery" }, { history: "initial-held" }, { history: "auto-only" }] as const)(
		"creates and attaches a revived tab for a client that lost it while another client discovered it discarded ($history)",
		async ({ history }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [baseline, current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dc = bridge.cdpConnected(d);
			await flush();
			request(bridge, dc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, dc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			for (const rpc of ext.pending("attach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, discarded: true } }));
			await flush();
			for (const rpc of ext.pending("detach")) {
				bridge.extMessage(
					ext,
					JSON.stringify({ t: "detached", tabId: rpc.tabId, reason: "target_closed", relayInitiated: true }),
				);
				await flush();
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			// Q enables only auto-attach before C's discovery, so no initial command retires the discarded target.
			const q = new FakeCdpSocket();
			const qc = bridge.cdpConnected(q);
			await flush();
			const qConfig =
				history === "auto-only"
					? request(bridge, qc, "Target.setAutoAttach", { autoAttach: true, flatten: true })
					: undefined;
			await flush();
			// C learns of the discarded target through initial discovery, as the existing discovery contract requires.
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			expect(targetNotices(c, targetId(2), "Target.targetCreated")).toHaveLength(1);
			let held: ExtRpc<"attach"> | undefined;
			let cConfig: number | undefined;
			if (history === "initial-held") {
				bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 3 }) }));
				await flush();
				held = ext.pending("attach").find(rpc => rpc.tabId === 3);
				expect(held).toBeDefined();
				cConfig = request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
				await flush();
				expect(c.messages.find(message => message.id === cConfig)).toBeUndefined();
			}
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: current }));
			await flush();
			const revived = ext.pending("attach").filter(rpc => rpc.tabId === 2);
			expect(revived).toHaveLength(1);
			await answerCapturedRpc(bridge, ext, revived[0]!, { ok: true, result: {} });
			if (held) await answerCapturedRpc(bridge, ext, held, { ok: true, result: {} });
			const dCreated = targetNotices(d, targetId(2), "Target.targetCreated");
			const dAttached = targetNotices(d, targetId(2, "tab"), "Target.attachedToTarget");
			expect(dCreated).toHaveLength(2);
			expect(dAttached).toHaveLength(2);
			expect(d.messages.indexOf(dCreated[1]!)).toBeLessThan(d.messages.indexOf(dAttached[1]!));
			expect(targetNotices(c, targetId(2), "Target.targetCreated")).toHaveLength(1);
			expect(targetNotices(c, targetId(2), "Target.targetInfoChanged").at(-1)).toMatchObject({
				params: { targetInfo: { url: current.url } },
			});
			if (cConfig !== undefined) {
				expect(c.messages.filter(message => message.id === cConfig)).toEqual([{ id: cConfig, result: {} }]);
				expect(targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
			}
			if (qConfig !== undefined) {
				expect(q.messages.filter(message => message.id === qConfig)).toEqual([{ id: qConfig, result: {} }]);
				expect(targetNotices(q, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
				expect(targetNotices(q, targetId(2), "Target.targetCreated")).toEqual([]);
			}
			const page = await attachPage(bridge, ext, d, dc, 2, "chrome/run-1");
			await expectPageUsable(bridge, ext, d, dc, page);
		},
	);

	it("creates and attaches a refused target for waiting clients when a worker claims it", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 1 }), tab({ tabId: 2 })], [], "run-1");
		await flush();
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		const refused = request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, {
			ok: false,
			error: "Cannot access a chrome-extension:// URL of different extension",
		});
		expectCommandError(x, refused);
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		for (const rpc of ext.pending("attach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		const worker = new FakeCdpSocket();
		const wc = bridge.cdpConnected(worker, targetId(2));
		await flush();
		const attach = ext.pending("attach").find(rpc => rpc.tabId === 2);
		expect(attach).toMatchObject({ clearForeignFrames: true });
		const group = ext.pending("group").find(rpc => rpc.tabIds.includes(2));
		expect(group).toMatchObject({ tabIds: [2], title: "omp" });
		if (group) await answerCapturedRpc(bridge, ext, group, { ok: true, result: { grouped: { "2": 42 } } });
		await answerCapturedRpc(bridge, ext, attach!, { ok: true, result: {} });
		expectCreatedBeforeOffer(c, 2);
		const page = await attachPage(bridge, ext, worker, wc, 2, "chrome/run-1");
		await expectPageUsable(bridge, ext, worker, wc, page);
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
	});

	it.each([{ order: "success-before-B" }, { order: "error-after-B" }, { order: "error-before-B" }] as const)(
		"keeps a target announced when a Chrome detach supersedes the initial auto-attach attempt ($order)",
		async ({ order }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			await flush();
			request(bridge, dConn, "Target.setDiscoverTargets", { discover: true });
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			const discover = request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			const config = [discover, request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true })];
			await flush();
			const a = ext.pending("attach")[0]!;
			bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
			await flush();
			const b = ext.pending("attach").find(rpc => rpc.id !== a.id)!;
			expect(b).toBeDefined();
			const afterDetach = d.messages.length;
			if (order === "error-after-B") await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
			await answerCapturedRpc(
				bridge,
				ext,
				a,
				order === "success-before-B" ? { ok: true, result: {} } : { ok: false, error: "older Chrome refusal" },
			);
			if (order !== "error-after-B") await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
			for (const rpc of ext.pending("detach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expect(d.messages.slice(afterDetach).filter(message => message.method === "Target.targetDestroyed")).toEqual(
				[],
			);
			expect(targetNotices(d, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
			expect(targetNotices(d, targetId(2), "Target.targetCreated")).toHaveLength(2);
			for (const id of config) expect(c.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
			expect(targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
			expect(ext.rpcs("detach")).toEqual([]);
			expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
			await expectPageUsable(bridge, ext, c, cc, page);
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, url: "chrome://settings/" } }));
			await flush();
			expect(c.messages).toContainEqual(
				expect.objectContaining({
					method: "Target.detachedFromTarget",
					params: expect.objectContaining({ sessionId: page }),
				}),
			);
			for (const rpc of ext.pending("detach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		},
	);

	const explicitHidden: Array<{ kind: TargetKind; cause: "restricted" | "protocol" }> = [
		{ kind: "page", cause: "restricted" },
		{ kind: "tab", cause: "restricted" },
		{ kind: "page", cause: "protocol" },
		{ kind: "tab", cause: "protocol" },
	];
	it.each(explicitHidden)(
		"rejects an explicit attach whose current target became ineligible during the wait ($kind, $cause)",
		async ({ kind, cause }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			const id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2, kind), flatten: true });
			await flush();
			const a = ext.pending("attach")[0]!;
			if (cause === "restricted")
				bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, url: "chrome://settings/" } }));
			else bridge.extMessage(ext, helloFrame([current], [], "run-1", { discardedTabsProtocol: 0 }));
			await flush();
			const start = c.messages.length;
			await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
			expectCommandError(c, id);
			expect(c.messages.slice(start).filter(message => message.method === "Target.attachedToTarget")).toEqual([]);
			expect(bridge.listTargets()).toEqual([]);
			expect(ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(bridge, ext, ext.pending("detach")[0]!, { ok: true, result: {} });
		},
	);

	it.each([{ cause: "restricted" }, { cause: "protocol" }, { cause: "discard" }, { cause: "superseded" }] as const)(
		"errors once when a created target becomes unavailable during attachment ($cause)",
		async ({ cause }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			const id = request(bridge, cc, "Target.createTarget", { url: current.url });
			await flush();
			await answerCapturedRpc(bridge, ext, ext.pending("createTab")[0]!, { ok: true, result: { tab: current } });
			const a = ext.pending("attach")[0]!;
			if (cause === "protocol")
				bridge.extMessage(ext, helloFrame([current], [], "run-1", { discardedTabsProtocol: 0 }));
			else if (cause === "superseded")
				bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
			else
				bridge.extMessage(
					ext,
					JSON.stringify({
						t: "tabUpdated",
						tab: { ...current, ...(cause === "discard" ? { discarded: true } : { url: "chrome://settings/" }) },
					}),
				);
			await flush();
			const b = cause === "superseded" ? ext.pending("attach").find(rpc => rpc.id !== a.id) : undefined;
			await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
			if (b) {
				expect(c.messages.find(message => message.id === id)).toBeUndefined();
				await answerCapturedRpc(bridge, ext, b, { ok: false, error: "current Chrome refusal" });
			}
			for (const rpc of ext.pending("removeTab"))
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			for (const rpc of ext.pending("detach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expectCommandError(c, id);
			expect(c.messages.filter(message => message.method === "Target.attachedToTarget")).toEqual([]);
			expect(ext.rpcs("removeTab").every(rpc => rpc.tabId === 2)).toBeTrue();
			expect(ext.rpcs("detach").every(rpc => rpc.tabId === 2)).toBeTrue();
		},
	);

	it("releases a late hello attachment after its target becomes ineligible", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		const d = new FakeCdpSocket();
		const dc = bridge.cdpConnected(d);
		await flush();
		const page = await attachPage(bridge, ext, d, dc, 2, "chrome/run-1");
		const back = new FakeExtSocket();
		await connectInstanceEach(bridge, back, "chrome", [current], [], "run-1");
		await flush();
		const a = back.pending("attach")[0]!;
		bridge.extMessage(back, JSON.stringify({ t: "tabUpdated", tab: { ...current, url: "chrome://settings/" } }));
		await flush();
		expect(d.messages).toContainEqual(
			expect.objectContaining({
				method: "Target.detachedFromTarget",
				params: expect.objectContaining({ sessionId: page }),
			}),
		);
		const start = d.messages.length;
		await answerCapturedRpc(bridge, back, a, { ok: true, result: {} });
		expect(back.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
		expectNoRetirementSince(d, start);
		expect(d.messages.slice(start).filter(message => message.method === "Target.attachedToTarget")).toEqual([]);
		await answerCapturedRpc(bridge, back, back.pending("detach")[0]!, { ok: true, result: {} });
	});

	it.each([{ source: "upsert" }, { source: "detach" }] as const)(
		"does not create or auto-attach a target that hello replay removes ($source)",
		async ({ source }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 1 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dc = bridge.cdpConnected(d);
			await flush();
			request(bridge, dc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, dc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, { ok: true, result: {} });
			const page = await attachPage(bridge, ext, d, dc, 1, "chrome/run-1");
			bridge.extClosed(ext);
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			const back = new FakeExtSocket();
			bridge.extConnected(back);
			await flush();
			const removed = source === "upsert" ? 5 : 1;
			bridge.extMessage(
				back,
				JSON.stringify({
					t: "cdpEvent",
					tabId: 1,
					method: "Page.frameNavigated",
					params: { frame: { id: "before-retire" } },
				}),
			);
			await flush();
			bridge.extMessage(
				back,
				JSON.stringify(
					source === "upsert"
						? { t: "tabCreated", tab: tab({ tabId: 5 }) }
						: { t: "detached", tabId: 1, reason: "replaced_with_devtools" },
				),
			);
			await flush();
			bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: removed }));
			await flush();
			bridge.extMessage(back, helloWith([current], [1]));
			await flush();
			expect(d.messages).toContainEqual({
				sessionId: page,
				method: "Page.frameNavigated",
				params: { frame: { id: "before-retire" } },
			});
			const erroneous = back.pending("attach").filter(rpc => rpc.tabId === removed);
			for (const rpc of erroneous)
				await answerCapturedRpc(bridge, back, rpc, { ok: false, error: "removed during replay" });
			expect(targetNotices(c, targetId(removed))).toEqual([]);
			expect(targetNotices(c, targetId(removed, "tab"))).toEqual([]);
			expect(back.rpcs("attach").filter(rpc => rpc.tabId === removed)).toEqual([]);
			for (const rpc of back.pending("attach")) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
		},
	);

	const releaseOffers: Array<{ discover: boolean; pageHolder: boolean }> = [
		{ discover: true, pageHolder: false },
		{ discover: false, pageHolder: false },
		{ discover: true, pageHolder: true },
		{ discover: false, pageHolder: true },
	];
	it.each(releaseOffers)(
		"does not reoffer a released automatic tab session before target retirement ($discover, $pageHolder)",
		async ({ discover, pageHolder }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			if (discover) {
				request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
				await flush();
			}
			request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, { ok: true, result: {} });
			const automatic = automaticSession(c, 2);
			const page = pageHolder ? await attachPage(bridge, ext, c, cc, 2, "chrome/run-1") : undefined;
			request(bridge, cc, "Target.detachFromTarget", { sessionId: automatic });
			await flush();
			for (const rpc of ext.pending("detach")) {
				bridge.extMessage(
					ext,
					JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed", relayInitiated: true }),
				);
				await flush();
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			const offers = targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget");
			const attaches = ext.rpcs("attach");
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, title: "New title" } }));
			await flush();
			bridge.extMessage(ext, helloWith([{ ...current, title: "New title" }], pageHolder ? [2] : []));
			await flush();
			expect(targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget")).toEqual(offers);
			expect(ext.rpcs("attach")).toEqual(attaches);
			if (page) await expectPageUsable(bridge, ext, c, cc, page);
			bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "canceled_by_user" }));
			await flush();
			bridge.extMessage(
				ext,
				JSON.stringify({ t: "tabUpdated", tab: { ...current, url: "https://example.com/revived" } }),
			);
			await flush();
			const fresh = ext.pending("attach");
			expect(fresh).toHaveLength(1);
			await answerCapturedRpc(bridge, ext, fresh[0]!, { ok: true, result: {} });
			expect(targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(2);
		},
	);

	it("does not retract a replacement when an obsolete explicit attach is refused", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const a = ext.pending("attach")[0]!;
		bridge.extMessage(ext, helloWith([]));
		await flush();
		const replacement = tab({ tabId: 2, url: "https://example.com/replacement", title: "Replacement" });
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
		await flush();
		const bId = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const b = ext.pending("attach").find(rpc => rpc.id !== a.id)!;
		await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
		const page = session(c, bId);
		const start = c.messages.length;
		await answerCapturedRpc(bridge, ext, a, { ok: false, error: "old refusal" });
		expectCommandError(c, id);
		expectNoRetirementSince(c, start);
		expect(ext.rpcs("detach")).toEqual([]);
		expect(ext.rpcs("removeTab")).toEqual([]);
		expect(bridge.listTargets()).toContainEqual(
			expect.objectContaining({ id: targetId(2), url: replacement.url, title: replacement.title }),
		);
		await expectPageUsable(bridge, ext, c, cc, page);
	});

	it("does not recreate a released replacement tab session when an obsolete initial attach completes", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const baseline = tab({ tabId: 1 });
		await connectInstanceEach(bridge, ext, "chrome", [baseline, tab({ tabId: 2 })], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		const discover = request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const config = [discover, request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true })];
		await flush();
		const a = ext.pending("attach").find(rpc => rpc.tabId === 2)!;
		await answerCapturedRpc(
			bridge,
			ext,
			ext.pending("attach").find(rpc => rpc.tabId === 1)!,
			{ ok: true, result: {} },
		);
		bridge.extMessage(ext, helloWith([baseline], [1]));
		await flush();
		const replacement = tab({ tabId: 2, url: "https://example.com/replacement", title: "Replacement" });
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
		await flush();
		const b = ext.pending("attach").find(rpc => rpc.tabId === 2 && rpc.id !== a.id)!;
		await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
		// B already owns the attachment; do not let attachPage acknowledge held A.
		const pageCommand = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const page = session(c, pageCommand);
		expect(ext.pending("attach")).toEqual([a]);
		request(bridge, cc, "Target.detachFromTarget", { sessionId: automaticSession(c, 2) });
		await flush();
		const start = c.messages.length;
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		expect(
			targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget").filter(
				message => c.messages.indexOf(message) >= start,
			),
		).toEqual([]);
		expectNoRetirementSince(c, start);
		for (const id of config) expect(c.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
		expect(ext.rpcs("detach")).toEqual([]);
		expect(ext.rpcs("removeTab")).toEqual([]);
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2), url: replacement.url }));
		await expectPageUsable(bridge, ext, c, cc, page);
	});
});

const transportCases: Array<{ identity: PeerIdentity; disconnect: Disconnect; probe: "empty" | "attached" }> = [
	{ identity: "named", disconnect: "close-first", probe: "empty" },
	{ identity: "named", disconnect: "replacement", probe: "empty" },
	{ identity: "named", disconnect: "replacement", probe: "attached" },
	{ identity: "sessionless", disconnect: "close-first", probe: "empty" },
	{ identity: "sessionless", disconnect: "replacement", probe: "empty" },
	{ identity: "sessionless", disconnect: "replacement", probe: "attached" },
];

describe("RelayBridge transport and create outcomes", () => {
	const reconciliationCases: Array<{ consumer: "initial" | "hello"; disconnect: Disconnect }> = [
		{ consumer: "initial", disconnect: "close-first" },
		{ consumer: "hello", disconnect: "close-first" },
		{ consumer: "initial", disconnect: "replacement" },
		{ consumer: "hello", disconnect: "replacement" },
	];
	it.each(reconciliationCases)(
		"retains sessions when a socket loss interrupts attachment reconciliation ($consumer, $disconnect)",
		async ({ consumer, disconnect }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dc = bridge.cdpConnected(d);
			await flush();
			request(bridge, dc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			const page = await attachPage(bridge, ext, d, dc, 2, "chrome/run-1");
			await setSwitch(bridge, ext, dc, page, FOCUS, true);
			if (consumer === "initial") {
				bridge.extClosed(ext);
				await flush();
			}
			const reconciling = new FakeExtSocket();
			await connectInstanceEach(bridge, reconciling, "chrome", [current], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			const config =
				consumer === "initial"
					? request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true })
					: undefined;
			await flush();
			expect(reconciling.pending("attach").map(rpc => rpc.tabId)).toEqual([2]);
			const start = d.messages.length;
			const back = new FakeExtSocket();
			if (disconnect === "close-first") {
				bridge.extClosed(reconciling);
				await flush();
				expectNoRetirementSince(d, start);
			}
			await connectInstanceEach(bridge, back, "chrome", [current], [], "run-1");
			await flush();
			for (const rpc of back.pending("attach")) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			await answerSwitches(bridge, back);
			expectNoRetirementSince(d, start);
			expect(d.attachedSessions()).toEqual([page]);
			if (config !== undefined)
				expect(c.messages.filter(message => message.id === config)).toEqual([{ id: config, result: {} }]);
			expect(switchSends(back, FOCUS)).toContain(true);
			await expectPageUsable(bridge, back, d, dc, page);
		},
	);

	it.each(transportCases)(
		"keeps the original socket-loss cause while explicit attach waits for a detach ($disconnect, $identity, $probe)",
		async ({ identity, disconnect, probe }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const run = identity === "named" ? "run-1" : "";
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], run);
			await flush();
			const x = new FakeCdpSocket();
			const xc = bridge.cdpConnected(x);
			await flush();
			const page = await attachPage(bridge, ext, x, xc, 2, run ? "chrome/run-1" : "chrome");
			request(bridge, xc, "Target.detachFromTarget", { sessionId: page });
			await flush();
			expect(ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
			const y = new FakeCdpSocket();
			const yc = bridge.cdpConnected(y);
			await flush();
			const id = request(bridge, yc, "Target.attachToTarget", { targetId: targetId(2, "page", run), flatten: true });
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			const back = new FakeExtSocket();
			if (disconnect === "close-first") {
				bridge.extClosed(ext);
				await flush();
			} else {
				await connectInstanceEach(bridge, back, "chrome", [current], probe === "attached" ? [2] : [], run);
				await flush();
			}
			const erroneous = back.pending("attach");
			for (const rpc of erroneous) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			if (disconnect === "replacement") expect(erroneous).toEqual([]);
			const cause = disconnect === "replacement" ? "a new socket replaced it" : "it closed";
			const code = instanceCode(run ? "chrome/run-1" : "chrome");
			expectCommandError(
				y,
				id,
				`Cannot attach to tab ${code}:2 (${current.url}): relay extension socket lost: ${cause}`,
			);
			expect(y.attachedSessions()).toEqual([]);
			if (disconnect === "close-first") {
				await connectInstanceEach(bridge, back, "chrome", [current], [], run);
				await flush();
			}
			await answerSwitches(bridge, back);
			const fresh = await attachPage(bridge, back, y, yc, 2, run ? "chrome/run-1" : "chrome");
			await expectPageUsable(bridge, back, y, yc, fresh);
		},
	);

	const createLossCases: Array<{
		stage: "attach-rpc" | "detach-wait";
		identity: PeerIdentity;
		disconnect: Disconnect;
		probe: "empty" | "attached";
		recovery: "matching" | "changed-url";
	}> = [
		...transportCases.flatMap(entry =>
			(["attach-rpc", "detach-wait"] as const).map(stage => ({ ...entry, stage, recovery: "matching" as const })),
		),
		...(["named", "sessionless"] as const).map(identity => ({
			stage: "attach-rpc" as const,
			identity,
			disconnect: "close-first" as const,
			probe: "empty" as const,
			recovery: "changed-url" as const,
		})),
	];
	it.each(createLossCases)(
		"errors once with the socket-loss cause when create attachment loses its socket ($stage, $disconnect, $identity, $probe, $recovery)",
		async ({ stage, identity, disconnect, probe, recovery }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const run = identity === "named" ? "run-1" : "";
			const current = tab({ tabId: 2, url: "https://example.com/created" });
			await connectInstanceEach(bridge, ext, "chrome", [], [], run);
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			const id = request(bridge, cc, "Target.createTarget", { url: current.url });
			await flush();
			const create = ext.pending("createTab")[0]!;
			let offeredBeforeLoss = 0;
			if (stage === "detach-wait") {
				bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: current }));
				await flush();
				await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, { ok: true, result: {} });
				offeredBeforeLoss = targetNotices(c, targetId(2, "tab", run), "Target.attachedToTarget").length;
				request(bridge, cc, "Target.detachFromTarget", { sessionId: automaticSession(c, 2, run) });
				await flush();
				expect(ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
			}
			await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: current } });
			if (stage === "attach-rpc") expect(ext.pending("attach").map(rpc => rpc.tabId)).toEqual([2]);
			else expect(ext.pending("attach")).toEqual([]);
			const back = new FakeExtSocket();
			if (disconnect === "close-first") {
				bridge.extClosed(ext);
				await flush();
			} else {
				await connectInstanceEach(bridge, back, "chrome", [current], probe === "attached" ? [2] : [], run);
				await flush();
			}
			const extraAttaches = back.pending("attach");
			for (const rpc of extraAttaches) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			if (stage === "detach-wait" && disconnect === "replacement") expect(extraAttaches).toEqual([]);
			// Connected cleanup must retire the offered target before the command replies.
			if (disconnect === "replacement") {
				const close = back.pending("removeTab");
				expect(close.map(rpc => rpc.tabId)).toEqual([2]);
				expect(c.messages.filter(message => message.id === id)).toEqual([]);
				bridge.extMessage(back, JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed" }));
				await flush();
				await answerCapturedRpc(bridge, back, close[0]!, { ok: true, result: {} });
				bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
				await flush();
			}
			const replies = c.messages.filter(message => message.id === id);
			expect(replies).toHaveLength(1);
			expect(replies[0]).toMatchObject({
				error: {
					message: expect.stringContaining(
						`relay extension socket lost: ${disconnect === "replacement" ? "a new socket replaced it" : "it closed"}`,
					),
				},
			});
			expect(replies[0]).not.toHaveProperty("result");
			if (disconnect === "close-first") {
				const reported =
					recovery === "changed-url" ? { ...current, url: "https://example.com/new-owner" } : current;
				await connectInstanceEach(bridge, back, "chrome", [reported], [], run);
				await flush();
				if (recovery === "changed-url") {
					expect(back.rpcs("removeTab")).toEqual([]);
					for (const rpc of back.pending("attach"))
						await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
					expectCreatedBeforeOffer(c, 2, run);
					expect(bridge.listTargets()).toContainEqual(
						expect.objectContaining({ id: targetId(2, "page", run), url: reported.url }),
					);
					return;
				}
			}
			const closes = back.rpcs("removeTab");
			expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
			if (disconnect === "close-first") {
				bridge.extMessage(back, JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed" }));
				await flush();
				for (const rpc of back.pending("removeTab"))
					await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
				await flush();
			}
			for (const rpc of back.pending("attach")) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			expect(bridge.listTargets()).toEqual([]);
			expect(c.messages.filter(message => message.method === "OMP.debuggerDetached")).toEqual([]);
			for (const offer of targetNotices(c, targetId(2, "tab", run), "Target.attachedToTarget")) {
				const params = offer.params;
				if (
					!params ||
					typeof params !== "object" ||
					!("sessionId" in params) ||
					typeof params.sessionId !== "string"
				) {
					throw new Error("automatic offer has no session id");
				}
				expect(c.messages).toContainEqual(
					expect.objectContaining({
						method: "Target.detachedFromTarget",
						params: expect.objectContaining({ sessionId: params.sessionId }),
					}),
				);
			}
			if (stage === "detach-wait")
				expect(targetNotices(c, targetId(2, "tab", run), "Target.attachedToTarget")).toHaveLength(
					offeredBeforeLoss,
				);
			const lateOfferStart = c.messages.length;
			bridge.extMessage(back, JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 3 }) }));
			await flush();
			const later = back.pending("attach").find(rpc => rpc.tabId === 3)!;
			expect(later).toBeDefined();
			await answerCapturedRpc(bridge, back, later, { ok: true, result: {} });
			expectCreatedBeforeOffer(c, 3, run);
			const lateOffers = targetNotices(c, targetId(2, "tab", run), "Target.attachedToTarget");
			expect(lateOffers.filter(message => c.messages.indexOf(message) >= lateOfferStart)).toEqual([]);
			expect(c.messages.filter(message => message.id === id)).toEqual(replies);
		},
	);

	it("closes an omitted unreturned created tab before its single error", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		const id = request(bridge, cc, "Target.createTarget", { url: "https://example.com/created" });
		await flush();
		await answerCapturedRpc(bridge, ext, ext.pending("createTab")[0]!, {
			ok: true,
			result: { tab: tab({ tabId: 2 }) },
		});
		const a = ext.pending("attach")[0]!;
		bridge.extMessage(ext, helloWith([]));
		await flush();
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		const close = ext.pending("removeTab");
		expect(close.map(rpc => rpc.tabId)).toEqual([2]);
		expect(c.messages.find(message => message.id === id)).toBeUndefined();
		await answerCapturedRpc(bridge, ext, close[0]!, { ok: true, result: {} });
		for (const rpc of ext.pending("detach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		expectCommandError(c, id);
		expect(bridge.listTargets()).toEqual([]);
	});

	it.each([{ recovery: "matching" }, { recovery: "changed-url" }, { recovery: "changed-run" }] as const)(
		"retries an authorized omitted-create close only for the same key and captured URL ($recovery)",
		async ({ recovery }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			const created = tab({ tabId: 2, url: "https://example.com/created" });
			const id = request(bridge, cc, "Target.createTarget", { url: created.url });
			await flush();
			await answerCapturedRpc(bridge, ext, ext.pending("createTab")[0]!, { ok: true, result: { tab: created } });
			const a = ext.pending("attach")[0]!;
			bridge.extMessage(ext, helloWith([]));
			await flush();
			await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
			expect(ext.pending("removeTab").map(rpc => rpc.tabId)).toEqual([2]);
			bridge.extClosed(ext);
			await flush();
			expectCommandError(c, id);
			const back = new FakeExtSocket();
			const run = recovery === "changed-run" ? "run-2" : "run-1";
			const current = recovery === "changed-url" ? { ...created, url: "https://example.com/user" } : created;
			await connectInstanceEach(bridge, back, "chrome", [current], [], run);
			await flush();
			if (recovery === "matching") {
				expect(back.pending("removeTab").map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, back, back.pending("removeTab")[0]!, { ok: true, result: {} });
				bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
				await flush();
				expect(bridge.listTargets()).toEqual([]);
			} else {
				expect(back.rpcs("removeTab")).toEqual([]);
				for (const rpc of back.pending("attach"))
					await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({ id: targetId(2, "page", run), url: current.url }),
				);
			}
		},
	);
});

describe("RelayBridge original create and attach run", () => {
	it("rejects a late create answer from a previous browser run without upserting it", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		const id = request(bridge, cc, "Target.createTarget", { url: "https://example.com/old" });
		await flush();
		const create = ext.pending("createTab")[0]!;
		bridge.extMessage(ext, helloWith([tab({ tabId: 1 })], [], "run-2"));
		await flush();
		await answerCapturedRpc(bridge, ext, create, {
			ok: true,
			result: { tab: tab({ tabId: 9, url: "https://example.com/old" }) },
		});
		for (const rpc of ext.pending("removeTab")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		expectCommandError(c, id);
		expect(bridge.listTargets().map(target => target.id)).toEqual([targetId(1, "page", "run-2")]);
		expect(ext.rpcs("removeTab")).toEqual([]);
		expect(ext.rpcs("attach")).toEqual([]);
	});

	const changedCreators: Array<{ creator: "connected" | "departed"; holds: "yes" | "no" }> = [
		{ creator: "connected", holds: "yes" },
		{ creator: "departed", holds: "no" },
		{ creator: "departed", holds: "yes" },
	];
	// connected/no is the dedicated F6-create-run row above, not a duplicate registration.
	it.each(changedCreators)(
		"does not act on another run's id after a create answer ($creator, $holds)",
		async ({ creator, holds }) => {
			const { bridge, ext, c, id, d, dc, current, page, start, groups, closes } =
				await runCreateAnswerAfterRunChange(creator, holds);
			expect(closes).toEqual([]);
			if (creator === "connected") expectCommandError(c, id);
			else expect(c.messages.filter(message => message.id === id)).toEqual([]);
			expect(ext.rpcs("group")).toEqual(groups);
			expectNoRetirementSince(d, start);
			expect(bridge.listTargets()).toEqual(
				holds === "yes" ? [expect.objectContaining({ id: targetId(9, "page", "run-2"), url: current.url })] : [],
			);
			if (page) await expectPageUsable(bridge, ext, d, dc, page, 9);
			bridge.extMessage(ext, helloWith(holds === "yes" ? [current] : [], page ? [9] : [], "run-2"));
			await flush();
			expect(ext.rpcs("removeTab")).toEqual([]);
		},
	);

	// Create 4b: an old successful attachment may still return the id of a live same-run replacement.
	it("returns the live same-run replacement id after an old create attachment succeeds", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		const id = request(bridge, cc, "Target.createTarget", { url: "https://example.com/created" });
		await flush();
		await answerCapturedRpc(bridge, ext, ext.pending("createTab")[0]!, {
			ok: true,
			result: { tab: tab({ tabId: 2, url: "https://example.com/created" }) },
		});
		const a = ext.pending("attach")[0]!;
		bridge.extMessage(ext, helloWith([]));
		await flush();
		const replacement = tab({ tabId: 2, url: "https://example.com/replacement", title: "Replacement" });
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
		await flush();
		const b = ext.pending("attach").find(rpc => rpc.id !== a.id)!;
		expect(b).toBeDefined();
		await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
		const pageCommand = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const page = session(c, pageCommand);
		expect(ext.pending("attach")).toEqual([a]);
		const sessions = c.attachedSessions();
		const start = c.messages.length;
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		expect(c.messages.filter(message => message.id === id)).toEqual([{ id, result: { targetId: targetId(2) } }]);
		expect(c.attachedSessions()).toEqual(sessions);
		expectNoRetirementSince(c, start);
		expect(ext.rpcs("detach")).toEqual([]);
		expect(ext.rpcs("removeTab")).toEqual([]);
		expect(bridge.listTargets()).toContainEqual(
			expect.objectContaining({
				id: targetId(2),
				url: replacement.url,
				title: replacement.title,
			}),
		);
		await expectPageUsable(bridge, ext, c, cc, page);
	});

	it("does not close a reused created-tab id after its browser run changed", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		const id = request(bridge, cc, "Target.createTarget", { url: "https://example.com/old" });
		await flush();
		await answerCapturedRpc(bridge, ext, ext.pending("createTab")[0]!, {
			ok: true,
			result: { tab: tab({ tabId: 2 }) },
		});
		const a = ext.pending("attach")[0]!;
		const current = tab({ tabId: 2, url: "https://example.com/new-run" });
		bridge.extMessage(ext, helloWith([current], [], "run-2"));
		await flush();
		const b = ext.pending("attach").find(rpc => rpc.id !== a.id)!;
		await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
		const d = new FakeCdpSocket();
		const dc = bridge.cdpConnected(d);
		await flush();
		const pageCommand = request(bridge, dc, "Target.attachToTarget", {
			targetId: targetId(2, "page", "run-2"),
			flatten: true,
		});
		await flush();
		const page = session(d, pageCommand);
		expect(ext.pending("attach")).toEqual([a]);
		const start = d.messages.length;
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		expectCommandError(c, id);
		expect(ext.rpcs("removeTab")).toEqual([]);
		expect(ext.rpcs("detach")).toEqual([]);
		expectNoRetirementSince(d, start);
		await expectPageUsable(bridge, ext, d, dc, page);
	});

	it.each([{ outcome: "success" }, { outcome: "refusal" }] as const)(
		"does not close a changed run's target when a create attach ends ($outcome)",
		async ({ outcome }) => {
			const { bridge, ext, c, id, a, d, dc, page, pendingBeforeAnswer, start, closes } =
				await runCreateAttachAfterRunChange(outcome);
			expect(pendingBeforeAnswer).toEqual([a]);
			expect(closes).toEqual([]);
			expectCommandError(c, id);
			expectNoRetirementSince(d, start);
			expect(ext.rpcs("detach")).toEqual([]);
			await expectPageUsable(bridge, ext, d, dc, page);
		},
	);

	it("does not close a new-run target from an older create RPC's late cleanup", async () => {
		jest.useFakeTimers();
		try {
			const { bridge, ext, c, id, replies, d, dc, page, start, closes } = await runLateCreateRunChange();
			expectCommandError(c, id);
			expect(closes).toEqual([]);
			expect(c.messages.filter(message => message.id === id)).toEqual(replies);
			expectNoRetirementSince(d, start);
			expect(ext.rpcs("detach")).toEqual([]);
			await expectPageUsable(bridge, ext, d, dc, page);
		} finally {
			jest.useRealTimers();
		}
	});

	// The same-run S1 and S4 cells are the retained rows, not duplicate schedules.
	it.each([{ run: "changed" }] as const)(
		"does not send an obsolete attach into a changed run after the old detach wait ($run)",
		async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			const old = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
			request(bridge, cc, "Target.detachFromTarget", { sessionId: old });
			await flush();
			const detach = ext.pending("detach")[0]!;
			const id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			const count = ext.rpcs("attach").length;
			const current = tab({ tabId: 2, url: "https://example.com/new-run" });
			bridge.extMessage(ext, helloWith([current], [], "run-2"));
			await flush();
			const freshId = request(bridge, cc, "Target.attachToTarget", {
				targetId: targetId(2, "page", "run-2"),
				flatten: true,
			});
			await flush();
			await answerCapturedRpc(bridge, ext, detach, { ok: true, result: {} });
			const attempts = ext.rpcs("attach").slice(count);
			for (const rpc of attempts) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expect(attempts).toHaveLength(1);
			expectCommandError(c, id);
			const page = session(c, freshId);
			await expectPageUsable(bridge, ext, c, cc, page);
		},
	);

	it.each([{ run: "changed" }] as const)("does not retry an obsolete attach into a changed run ($run)", async () => {
		const { bridge, ext, c, cc, a, b, start } = await runDiscardRevivalRetryAfterRunChange();
		expect(ext.rpcs("attach").map(rpc => rpc.id)).toEqual([a.id, b.id]);
		expectNoRetirementSince(c, start);
		expect(ext.rpcs("detach")).toEqual([]);
		const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-2");
		await expectPageUsable(bridge, ext, c, cc, page);
	});
});

interface SwitchReleaseFixture {
	bridge: RelayBridge;
	ext: FakeExtSocket;
	cdp: FakeCdpSocket;
	conn: number;
	current: TabSnapshot;
	reset: ExtRpc<"send">;
	run: string;
}

/** S7's public prefix, shared by the distinct release-boundary schedules below. */
async function switchRelease(identity: PeerIdentity = "named"): Promise<SwitchReleaseFixture> {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const run = identity === "named" ? "run-1" : "";
	const current = tab({ tabId: 2, title: "Original" });
	await connectInstanceEach(bridge, ext, "chrome", [current], [], run);
	await flush();
	const cdp = new FakeCdpSocket();
	const conn = bridge.cdpConnected(cdp);
	await flush();
	request(bridge, conn, "Target.setDiscoverTargets", { discover: true });
	await flush();
	const page = await attachPage(bridge, ext, cdp, conn, 2, run ? "chrome/run-1" : "chrome");
	await setSwitch(bridge, ext, conn, page, FOCUS, true);
	request(bridge, conn, "Target.detachFromTarget", { sessionId: page });
	await flush();
	const reset = ext.pending("send").find(rpc => rpc.method === FOCUS)!;
	expect(reset).toMatchObject({ tabId: 2, params: { enabled: false } });
	expect(ext.rpcs("detach")).toEqual([]);
	return { bridge, ext, cdp, conn, current, reset, run };
}

async function recreateDuringRelease(fixture: SwitchReleaseFixture): Promise<TabSnapshot> {
	const { bridge, ext, run } = fixture;
	bridge.extMessage(ext, helloWith([], [], run));
	await flush();
	const replacement = tab({ tabId: 2, url: "https://example.com/replacement", title: "Replacement" });
	bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
	await flush();
	return replacement;
}

describe("RelayBridge release commit and acquisition barriers", () => {
	it("finishes an authorized physical detach for an unheld unattempted replacement", async () => {
		const f = await switchRelease();
		await recreateDuringRelease(f);
		await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
		expect(f.ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
		await answerCapturedRpc(f.bridge, f.ext, f.ext.pending("detach")[0]!, { ok: true, result: {} });
	});

	it("does not detach a replacement with a pending attachment after a switch wait", async () => {
		const f = await switchRelease();
		const replacement = await recreateDuringRelease(f);
		const y = new FakeCdpSocket();
		const yc = f.bridge.cdpConnected(y);
		await flush();
		const id = request(f.bridge, yc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const b = f.ext.pending("attach")[0]!;
		await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
		const erroneous = f.ext.pending("detach");
		for (const rpc of erroneous) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
		await answerCapturedRpc(f.bridge, f.ext, b, { ok: true, result: {} });
		expect(erroneous).toEqual([]);
		expectNoRetirementSince(y, 0);
		expect(f.bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2), url: replacement.url }));
		await expectPageUsable(f.bridge, f.ext, y, yc, session(y, id));
	});

	it("does not detach an attached replacement while its initial auto-attach reply waits for another tab", async () => {
		const f = await switchRelease();
		await recreateDuringRelease(f);
		f.bridge.extMessage(f.ext, JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 1 }) }));
		await flush();
		const y = new FakeCdpSocket();
		const yc = f.bridge.cdpConnected(y);
		await flush();
		const id = request(f.bridge, yc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		const b = f.ext.pending("attach").find(rpc => rpc.tabId === 2)!;
		const u = f.ext.pending("attach").find(rpc => rpc.tabId === 1)!;
		await answerCapturedRpc(f.bridge, f.ext, b, { ok: true, result: {} });
		expect(y.attachedSessions()).toEqual([]);
		await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
		const erroneous = f.ext.pending("detach");
		for (const rpc of erroneous) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
		await answerCapturedRpc(f.bridge, f.ext, u, { ok: true, result: {} });
		expect(erroneous).toEqual([]);
		expect(y.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
		expect(targetNotices(y, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
		const page = await attachPage(f.bridge, f.ext, y, yc, 2, "chrome/run-1");
		await expectPageUsable(f.bridge, f.ext, y, yc, page);
	});

	it.each([{ identity: "named" }, { identity: "sessionless" }] as const)(
		"does not detach a reused tab id in another browser run after a switch wait ($identity)",
		async ({ identity }) => {
			const { f, back, y, yc, page, extra, later } = await runDetachAfterSwitchWaitRunChange(identity);
			expect([...extra, ...later]).toEqual([]);
			expect(back.rpcs("removeTab")).toEqual([]);
			await expectPageUsable(f.bridge, back, y, yc, page);
		},
	);

	const commitCases: Array<{
		consumer: "explicit" | "automatic";
		settlement: "echo-first" | "result-first" | "error" | "timeout";
	}> = (["explicit", "automatic"] as const).flatMap(consumer =>
		(["echo-first", "result-first", "error", "timeout"] as const).map(settlement => ({ consumer, settlement })),
	);
	it.each(commitCases)(
		"waits for a committed detach before attaching a recreated target ($consumer, $settlement)",
		async ({ consumer, settlement }) => {
			if (settlement === "timeout") jest.useFakeTimers();
			try {
				const f = await switchRelease();
				await recreateDuringRelease(f);
				await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
				const detach = f.ext.pending("detach")[0]!;
				expect(detach).toBeDefined();
				const y = new FakeCdpSocket();
				const yc = f.bridge.cdpConnected(y);
				await flush();
				const id = request(
					f.bridge,
					yc,
					consumer === "explicit" ? "Target.attachToTarget" : "Target.setAutoAttach",
					consumer === "explicit" ? { targetId: targetId(2), flatten: true } : { autoAttach: true, flatten: true },
				);
				await flush();
				const early = f.ext.pending("attach");
				if (settlement === "echo-first") {
					f.bridge.extMessage(
						f.ext,
						JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed", relayInitiated: true }),
					);
					await flush();
				}
				if (settlement === "timeout") {
					jest.advanceTimersByTime(20_000);
					await flush();
				} else {
					await answerCapturedRpc(
						f.bridge,
						f.ext,
						detach,
						settlement === "error" ? { ok: false, error: "detach refused" } : { ok: true, result: {} },
					);
				}
				const attaches = f.ext.pending("attach");
				for (const rpc of attaches) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
				expect(early).toEqual([]);
				expect(attaches.map(rpc => rpc.tabId)).toEqual([2]);
				const page =
					consumer === "explicit" ? session(y, id) : await attachPage(f.bridge, f.ext, y, yc, 2, "chrome/run-1");
				if (settlement === "result-first") {
					f.bridge.extMessage(
						f.ext,
						JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed", relayInitiated: true }),
					);
					await flush();
					const targets = request(f.bridge, yc, "Target.getTargets");
					await flush();
					expect(y.messages.find(message => message.id === targets)).toMatchObject({
						result: { targetInfos: [expect.objectContaining({ targetId: targetId(2), attached: true })] },
					});
				}
				await expectPageUsable(f.bridge, f.ext, y, yc, page);
			} finally {
				if (settlement === "timeout") jest.useRealTimers();
			}
		},
	);

	it.each(transportCases)(
		"keeps the waiting attach origin across another object's committed detach ($identity, $disconnect, $probe)",
		async ({ identity, disconnect, probe }) => {
			const f = await switchRelease(identity);
			const replacement = await recreateDuringRelease(f);
			await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
			expect(f.ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
			const y = new FakeCdpSocket();
			const yc = f.bridge.cdpConnected(y);
			await flush();
			const id = request(f.bridge, yc, "Target.attachToTarget", {
				targetId: targetId(2, "page", f.run),
				flatten: true,
			});
			await flush();
			const early = f.ext.pending("attach");
			const back = new FakeExtSocket();
			if (disconnect === "close-first") {
				f.bridge.extClosed(f.ext);
				await flush();
			} else {
				await connectInstanceEach(f.bridge, back, "chrome", [replacement], probe === "attached" ? [2] : [], f.run);
				await flush();
			}
			for (const rpc of back.pending("attach"))
				await answerCapturedRpc(f.bridge, back, rpc, { ok: true, result: {} });
			expect(early).toEqual([]);
			const code = instanceCode(f.run ? "chrome/run-1" : "chrome");
			expectCommandError(
				y,
				id,
				`Cannot attach to tab ${code}:2 (${replacement.url}): relay extension socket lost: ${disconnect === "replacement" ? "a new socket replaced it" : "it closed"}`,
			);
			if (disconnect === "close-first") {
				await connectInstanceEach(f.bridge, back, "chrome", [replacement], [], f.run);
				await flush();
			}
			await answerSwitches(f.bridge, back);
			const page = await attachPage(f.bridge, back, y, yc, 2, f.run ? "chrome/run-1" : "chrome");
			await expectPageUsable(f.bridge, back, y, yc, page);
		},
	);

	it("finishes deferred cleanup when a replacement attach fails", async () => {
		const f = await switchRelease();
		await recreateDuringRelease(f);
		const y = new FakeCdpSocket();
		const yc = f.bridge.cdpConnected(y);
		await flush();
		const id = request(f.bridge, yc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const b = f.ext.pending("attach")[0]!;
		await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
		const early = f.ext.pending("detach");
		for (const rpc of early) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
		await answerCapturedRpc(f.bridge, f.ext, b, { ok: false, error: "replacement refused" });
		expect(early).toEqual([]);
		expectCommandError(y, id);
		expect(f.ext.rpcs("detach").map(rpc => rpc.tabId)).toEqual([2]);
		for (const rpc of f.ext.pending("detach"))
			await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
	});

	it("joins a repeated same-object release after probe adoption", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
		request(bridge, cc, "Target.detachFromTarget", { sessionId: page });
		await flush();
		const d = ext.pending("detach")[0]!;
		bridge.extMessage(ext, helloWith([current], [2]));
		await flush();
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, url: "chrome://settings/" } }));
		await flush();
		await answerSwitches(bridge, ext);
		const detaches = ext.pending("detach");
		for (const rpc of detaches) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		expect(detaches.map(rpc => rpc.id)).toEqual([d.id]);
		expect(bridge.listTargets()).toEqual([]);
	});
});

interface BoundReleaseFixture {
	bridge: RelayBridge;
	ext: FakeExtSocket;
	cdp: FakeCdpSocket;
	conn: number;
	current: TabSnapshot;
	detach: ExtRpc<"detach">;
}

/** D1 is committed; B's restricted-URL release is still behind its captured switch replies. */
async function boundRelease(separateDeadline = false): Promise<BoundReleaseFixture> {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const current = tab({ tabId: 2, url: "https://example.com/replacement" });
	await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
	await flush();
	const cdp = new FakeCdpSocket();
	const conn = bridge.cdpConnected(cdp);
	await flush();
	request(bridge, conn, "Target.setDiscoverTargets", { discover: true });
	await flush();
	const page = await attachPage(bridge, ext, cdp, conn, 2, "chrome/run-1");
	request(bridge, conn, "Target.detachFromTarget", { sessionId: page });
	await flush();
	const detach = ext.pending("detach")[0]!;
	expect(detach).toBeDefined();
	if (separateDeadline) jest.advanceTimersByTime(1);
	bridge.extMessage(ext, helloWith([]));
	await flush();
	bridge.extMessage(ext, helloWith([current], [2]));
	await flush();
	expect(ext.pending("send").filter(rpc => rpc.method === FOCUS || rpc.method === CHOOSER)).toHaveLength(2);
	bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, url: "chrome://settings/" } }));
	await flush();
	return { bridge, ext, cdp, conn, current, detach };
}

describe("RelayBridge overlapping logical releases", () => {
	const orders: Array<{
		order: "commit-during-wait" | "settled-before-commit" | "stale-probe" | "failed-then-requested" | "rebinding";
		settlement: "success" | "error" | "timeout";
	}> = [
		{ order: "commit-during-wait", settlement: "success" },
		{ order: "settled-before-commit", settlement: "success" },
		{ order: "stale-probe", settlement: "success" },
		{ order: "failed-then-requested", settlement: "error" },
		{ order: "failed-then-requested", settlement: "timeout" },
		{ order: "rebinding", settlement: "error" },
	];
	it.each(orders)(
		"joins overlapping releases of recreated objects after switch reset ($order, $settlement)",
		async ({ order, settlement }) => {
			if (settlement === "timeout") jest.useFakeTimers();
			try {
				if (order === "commit-during-wait") {
					const f = await switchRelease();
					await recreateDuringRelease(f);
					const y = new FakeCdpSocket();
					const yc = f.bridge.cdpConnected(y);
					await flush();
					const page = await attachPage(f.bridge, f.ext, y, yc, 2, "chrome/run-1");
					request(f.bridge, yc, "Target.detachFromTarget", { sessionId: page });
					await flush();
					await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
					await answerSwitches(f.bridge, f.ext);
					const detaches = f.ext.pending("detach");
					for (const rpc of detaches) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
					expect(detaches.map(rpc => rpc.tabId)).toEqual([2]);
					return;
				}
				const f = await boundRelease(settlement === "timeout");
				if (settlement === "timeout") {
					jest.advanceTimersByTime(19_999);
					await flush();
				} else {
					await answerCapturedRpc(
						f.bridge,
						f.ext,
						f.detach,
						settlement === "error" ? { ok: false, error: "Chrome refused detach" } : { ok: true, result: {} },
					);
				}
				if (order === "stale-probe") {
					f.bridge.extMessage(f.ext, helloWith([{ ...f.current, url: "chrome://settings/" }], [2]));
					await flush();
				}
				if (settlement !== "success") {
					f.bridge.extMessage(f.ext, helloWith([f.current], [2]));
					await flush();
					f.bridge.extMessage(
						f.ext,
						JSON.stringify({ t: "tabUpdated", tab: { ...f.current, url: "chrome://settings/" } }),
					);
					await flush();
				}
				let held: ExtRpc<"attach"> | undefined;
				let y: FakeCdpSocket | undefined;
				let yc: number | undefined;
				if (order === "rebinding") {
					f.bridge.extMessage(f.ext, helloWith([]));
					await flush();
					f.bridge.extMessage(f.ext, helloWith([f.current, tab({ tabId: 1 })]));
					await flush();
					y = new FakeCdpSocket();
					yc = f.bridge.cdpConnected(y);
					await flush();
					request(f.bridge, yc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
					await flush();
					const acquired = f.ext.pending("attach").find(rpc => rpc.tabId === 2)!;
					held = f.ext.pending("attach").find(rpc => rpc.tabId === 1)!;
					await answerCapturedRpc(f.bridge, f.ext, acquired, { ok: true, result: {} });
					expect(y.attachedSessions()).toEqual([]);
				}
				await answerSwitches(f.bridge, f.ext);
				if (held && yc !== undefined) {
					f.bridge.cdpClosed(yc);
					await flush();
					await answerCapturedRpc(f.bridge, f.ext, held, { ok: true, result: {} });
				}
				const later = f.ext.pending("detach").filter(rpc => rpc.id !== f.detach.id);
				for (const rpc of later) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
				expect(f.ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toHaveLength(settlement === "success" ? 1 : 2);
				f.bridge.extMessage(f.ext, JSON.stringify({ t: "tabUpdated", tab: f.current }));
				await flush();
				const targets = request(f.bridge, f.conn, "Target.getTargets");
				await flush();
				expect(f.cdp.messages.find(message => message.id === targets)).toMatchObject({
					result: {
						targetInfos: expect.arrayContaining([
							expect.objectContaining({ targetId: targetId(2), attached: false }),
						]),
					},
				});
				const before = f.ext.rpcs("attach").length;
				const pageId = request(f.bridge, f.conn, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
				await flush();
				const fresh = f.ext.rpcs("attach").slice(before);
				expect(fresh.map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(f.bridge, f.ext, fresh[0]!, { ok: true, result: {} });
				await expectPageUsable(f.bridge, f.ext, f.cdp, f.conn, session(f.cdp, pageId));
			} finally {
				if (settlement === "timeout") jest.useRealTimers();
			}
		},
	);

	it.each([{ tail: "queued-focus" }, { tail: "other-method" }] as const)(
		"waits for newer replacement switch tails before committing detach ($tail)",
		async ({ tail }) => {
			const f = await switchRelease();
			await recreateDuringRelease(f);
			const y = new FakeCdpSocket();
			const yc = f.bridge.cdpConnected(y);
			await flush();
			const page = await attachPage(f.bridge, f.ext, y, yc, 2, "chrome/run-1");
			request(f.bridge, yc, tail === "queued-focus" ? FOCUS : CHOOSER, { enabled: true }, page);
			await flush();
			request(f.bridge, yc, "Target.detachFromTarget", { sessionId: page });
			await flush();
			await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
			const pendingSwitches = f.ext.pending("send").filter(rpc => rpc.method === FOCUS || rpc.method === CHOOSER);
			expect(pendingSwitches.length).toBeGreaterThan(0);
			const early = f.ext.pending("detach");
			for (const rpc of early) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
			await answerSwitches(f.bridge, f.ext);
			const detaches = f.ext.pending("detach");
			for (const rpc of detaches) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
			expect(early).toEqual([]);
			expect(f.ext.rpcs("detach").map(rpc => rpc.tabId)).toEqual([2]);
		},
	);

	it.each([
		{ case: "same-object" },
		{ case: "same-object-child" },
		{ case: "recreated-object" },
		{ case: "cancelled-waiter" },
	] as const)(
		"does not release an attachment while a sent attach or its consumer is pending ($case)",
		async ({ case: shape }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const x = new FakeCdpSocket();
			const xc = bridge.cdpConnected(x);
			await flush();
			const id = request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			const a = ext.pending("attach")[0]!;
			if (shape === "recreated-object") {
				bridge.extMessage(ext, helloWith([]));
				await flush();
				bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, title: "Replacement" } }));
				await flush();
			} else if (shape === "cancelled-waiter") {
				bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, discarded: true } }));
				await flush();
				expectCommandError(x, id);
			}
			if (shape !== "recreated-object") {
				bridge.extMessage(ext, helloWith([current], [2]));
				await flush();
			}
			const y = new FakeCdpSocket();
			const yc = bridge.cdpConnected(y);
			await flush();
			const yId = request(bridge, yc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			const b = ext.pending("attach").find(rpc => rpc.id !== a.id);
			if (b) await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
			const yp = session(y, yId);
			if (shape === "same-object-child") {
				request(bridge, yc, "Target.setAutoAttach", { autoAttach: true, flatten: true }, yp);
				await flush();
				const arm = ext.pending("send").find(rpc => rpc.method === "Target.setAutoAttach")!;
				await answerCapturedRpc(bridge, ext, arm, { ok: true, result: {} });
				bridge.extMessage(
					ext,
					JSON.stringify({
						t: "cdpEvent",
						tabId: 2,
						method: "Target.attachedToTarget",
						params: { sessionId: "CHILD1", targetInfo: { targetId: "FRAME1", type: "iframe" } },
					}),
				);
				await flush();
			}
			request(bridge, yc, "Target.detachFromTarget", { sessionId: yp });
			await flush();
			const early = ext.pending("detach");
			for (const rpc of early) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
			expect(early).toEqual([]);
			if (shape === "same-object" || shape === "same-object-child") {
				const xp = session(x, id);
				await expectPageUsable(bridge, ext, x, xc, xp);
				expect(ext.rpcs("detach")).toEqual([]);
				if (shape === "same-object-child") {
					request(bridge, xc, "Target.setAutoAttach", { autoAttach: true, flatten: true }, xp);
					await flush();
					await answerCapturedRpc(
						bridge,
						ext,
						ext.pending("send").find(rpc => rpc.method === "Target.setAutoAttach")!,
						{ ok: true, result: {} },
					);
					expect(x.messages).toContainEqual(
						expect.objectContaining({
							sessionId: xp,
							method: "Target.attachedToTarget",
							params: expect.objectContaining({ sessionId: "CHILD1" }),
						}),
					);
				}
			} else {
				expectCommandError(x, id);
				expect(ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, ext, ext.pending("detach")[0]!, { ok: true, result: {} });
			}
		},
	);
});

describe("RelayBridge replacement cleanup and switch demand", () => {
	for (const cause of ["discarded", "restricted"] as const) {
		const title =
			cause === "discarded"
				? "does not join a lost-socket detach when the new probe requires release"
				: "retires a hidden survivor reported attached after its committed detach was lost";
		it(title, async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
			request(bridge, cc, "Target.detachFromTarget", { sessionId: page });
			await flush();
			expect(ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
			const back = new FakeExtSocket();
			await connectInstanceEach(
				bridge,
				back,
				"chrome",
				[{ ...current, ...(cause === "discarded" ? { discarded: true } : { url: "chrome://settings/" }) }],
				[2],
				"run-1",
			);
			await flush();
			expect(back.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(bridge, back, back.pending("detach")[0]!, { ok: true, result: {} });
			expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
			expect(back.rpcs("attach")).toEqual([]);
		});
	}

	const closeReplacements: Array<{ identity: PeerIdentity; recovery: "matching" | "changed-url" | "changed-run" }> = [
		{ identity: "named", recovery: "matching" },
		{ identity: "sessionless", recovery: "matching" },
		{ identity: "named", recovery: "changed-url" },
		{ identity: "sessionless", recovery: "changed-url" },
		{ identity: "named", recovery: "changed-run" },
	];
	// This is also SA9's sessionless admitted-close cell and CS13's sixth caller.
	it.each(closeReplacements)(
		"retries a queued close on the directly replacing socket ($identity, $recovery)",
		async ({ identity, recovery }) => {
			const { bridge, back, c, cc, page, id, initialCloseTabIds, nextRun, replacement } =
				await runCloseDirectReplacement(identity, recovery);
			expect(initialCloseTabIds).toEqual([2]);
			expectCommandError(c, id);
			if (recovery === "matching") {
				const retry = back.pending("removeTab");
				expect(retry.map(rpc => rpc.tabId)).toEqual([2]);
				bridge.extMessage(back, JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed" }));
				await flush();
				await answerCapturedRpc(bridge, back, retry[0]!, { ok: true, result: {} });
				bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
				await flush();
				expect(
					c.messages.filter(message => message.method === "OMP.debuggerDetached" && message.sessionId === page),
				).toEqual([]);
				expect(bridge.listTargets()).toEqual([]);
			} else {
				expect(back.rpcs("removeTab")).toEqual([]);
				await answerSwitches(bridge, back);
				const fresh = await attachPage(bridge, back, c, cc, 2, nextRun ? `chrome/${nextRun}` : "chrome");
				await expectPageUsable(bridge, back, c, cc, fresh);
				bridge.extMessage(back, helloWith([replacement], [2], nextRun));
				await flush();
				expect(back.rpcs("removeTab")).toEqual([]);
			}
		},
	);

	it.each([{ path: "release" }, { path: "owner-command" }] as const)(
		"repairs a switch whose send was lost by direct replacement ($path)",
		async ({ path }) => {
			const { bridge, back, x, xc, z, zc, zp, id, heldFocusSends, repair } =
				await runSwitchRepairOnDirectReplacement(path);
			expect(heldFocusSends).toHaveLength(1);
			expect(repair.map(rpc => rpc.params?.enabled)).toEqual([path === "owner-command"]);
			await answerCapturedRpc(bridge, back, repair[0]!, { ok: true, result: {} });
			if (path === "owner-command")
				expectCommandError(x, id, "relay extension socket lost: a new socket replaced it");
			else expect(x.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
			const liveConn = path === "release" ? zc : xc;
			const liveCdp = path === "release" ? z : x;
			const before = back.rpcs("send").length;
			const enable = request(bridge, liveConn, FOCUS, { enabled: true }, zp);
			await flush();
			const fresh = back
				.rpcs("send")
				.slice(before)
				.find(rpc => rpc.method === FOCUS)!;
			expect(fresh.params).toEqual({ enabled: true });
			await answerCapturedRpc(bridge, back, fresh, { ok: true, result: {} });
			expect(liveCdp.messages.find(message => message.id === enable)).toHaveProperty("result");
		},
	);

	it("keeps close attribution while another close remains pending", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
		const a = request(bridge, cc, "Target.closeTarget", { targetId: targetId(2) });
		await flush();
		const b = request(bridge, cc, "Target.closeTarget", { targetId: targetId(2) });
		await flush();
		const closes = ext.pending("removeTab");
		expect(closes).toHaveLength(2);
		await answerCapturedRpc(bridge, ext, closes[0]!, { ok: false, error: "dragging" });
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed" }));
		await flush();
		await answerCapturedRpc(bridge, ext, closes[1]!, { ok: true, result: {} });
		bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
		await flush();
		expect(c.messages.filter(message => message.method === "OMP.debuggerDetached")).toEqual([]);
		expectCommandError(c, a);
		expect(c.messages.filter(message => message.id === b)).toEqual([{ id: b, result: { success: true } }]);
		expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
		expect(bridge.listTargets()).toEqual([]);
	});

	it("clears retired switch demand after omission and live recovery", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		const xp = await attachPage(bridge, ext, x, xc, 2, "chrome/run-1");
		await setSwitch(bridge, ext, xc, xp, CHOOSER, true);
		bridge.extMessage(ext, helloWith([]));
		await flush();
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: current }));
		await flush();
		for (const rpc of ext.pending("detach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		const y = new FakeCdpSocket();
		const yc = bridge.cdpConnected(y);
		await flush();
		const yp = await attachPage(bridge, ext, y, yc, 2, "chrome/run-1");
		expect(switchSends(ext, CHOOSER)).toEqual([true, false]);
		await answerSwitches(bridge, ext);
		await setSwitch(bridge, ext, yc, yp, CHOOSER, true);
		expect(switchSends(ext, CHOOSER)).toEqual([true, false, true]);
		await expectPageUsable(bridge, ext, y, yc, yp);
	});

	it("preserves discard cancellation across a same-socket hello", async () => {
		const { bridge, ext, c, cc, id, repliesAfterDiscard, b } = await runDiscardCancellationAcrossHello();
		expect(repliesAfterDiscard).toEqual([{ id, result: {} }]);
		expect(b.map(rpc => rpc.tabId)).toEqual([2]);
		await answerCapturedRpc(bridge, ext, b[0]!, { ok: true, result: {} });
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
		expect(targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
		const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
		await expectPageUsable(bridge, ext, c, cc, page);
	});

	const replayRestoration: Array<{ counted: boolean; source: "tabCreated" | "tabUpdated"; identity: PeerIdentity }> = [
		true,
		false,
	].flatMap(counted =>
		(["tabCreated", "tabUpdated"] as const).flatMap(source =>
			(["named", "sessionless"] as const).map(identity => ({ counted, source, identity })),
		),
	);
	it.each(replayRestoration)(
		"retains a replay-restored cached key omitted by the snapshot ($counted, $source, $identity)",
		async ({ counted, source, identity }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const run = identity === "named" ? "run-1" : "";
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], run);
			await flush();
			bridge.extClosed(ext);
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			const back = new FakeExtSocket();
			bridge.extConnected(back);
			await flush();
			const restored = { ...current, url: "https://example.com/replayed", title: "Replayed" };
			bridge.extMessage(back, JSON.stringify({ t: source, tab: restored }));
			await flush();
			bridge.extMessage(back, helloFrame([], [], run, counted ? { tabEventsBeforeSnapshot: 0 } : {}));
			await flush();
			for (const rpc of back.pending("attach")) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({ id: targetId(2, "page", run), url: restored.url, title: restored.title }),
			);
			expectCreatedBeforeOffer(c, 2, run);
			bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
			await flush();
			expect(bridge.listTargets()).toEqual([]);
		},
	);

	it.each([{ close: "none" }, { close: "pending" }] as const)(
		"drops an omission's closing mark when replay restores the key ($close)",
		async ({ close }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, { ok: true, result: {} });
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
			const back = new FakeExtSocket();
			bridge.extConnected(back);
			await flush();
			bridge.extMessage(back, JSON.stringify({ t: "tabUpdated", tab: { ...current, title: "Restored" } }));
			await flush();
			const closeId =
				close === "pending" ? request(bridge, cc, "Target.closeTarget", { targetId: targetId(2) }) : undefined;
			await flush();
			bridge.extMessage(back, helloWith([]));
			await flush();
			expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
			for (const rpc of back.pending("attach")) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			const beforeDetach = back.rpcs("attach");
			bridge.extMessage(back, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
			await flush();
			const loss = c.messages.filter(
				message => message.method === "OMP.debuggerDetached" && message.sessionId === page,
			);
			expect(loss).toHaveLength(close === "none" ? 1 : 0);
			if (close === "none") {
				for (const rpc of back.pending("attach"))
					await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				expect(targetNotices(c, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(2);
				const fresh = await attachPage(bridge, back, c, cc, 2, "chrome/run-1");
				await expectPageUsable(bridge, back, c, cc, fresh);
			} else {
				expect(back.rpcs("attach")).toEqual(beforeDetach);
				expectCommandError(c, closeId!);
				for (const rpc of back.pending("removeTab"))
					await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				bridge.extMessage(back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
				await flush();
				expect(bridge.listTargets()).toEqual([]);
			}
		},
	);

	it("finishes an authorized physical detach when a probe reports an unheld replacement attached", async () => {
		const f = await switchRelease();
		const replacement = await recreateDuringRelease(f);
		f.bridge.extMessage(f.ext, helloWith([replacement], [2]));
		await flush();
		await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
		await answerSwitches(f.bridge, f.ext);
		expect(f.ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
		const detach = f.ext.pending("detach")[0]!;
		f.bridge.extMessage(
			f.ext,
			JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed", relayInitiated: true }),
		);
		await flush();
		await answerCapturedRpc(f.bridge, f.ext, detach, { ok: true, result: {} });
		const count = f.ext.rpcs("attach").length;
		const page = await attachPage(f.bridge, f.ext, f.cdp, f.conn, 2, "chrome/run-1");
		expect(f.ext.rpcs("attach").length).toBe(count + 1);
		await expectPageUsable(f.bridge, f.ext, f.cdp, f.conn, page);
	});

	it("releases a skipped obsolete detach after the holder's object is omitted", async () => {
		const f = await switchRelease();
		f.bridge.extMessage(f.ext, helloWith([]));
		await flush();
		const replacement = tab({ tabId: 2, title: "Replacement" });
		f.bridge.extMessage(f.ext, helloWith([replacement], [2]));
		await flush();
		const y = new FakeCdpSocket();
		const yc = f.bridge.cdpConnected(y);
		await flush();
		const page = await attachPage(f.bridge, f.ext, y, yc, 2, "chrome/run-1");
		await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
		await answerSwitches(f.bridge, f.ext);
		const early = f.ext.pending("detach");
		for (const rpc of early) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
		expect(early).toEqual([]);
		await expectPageUsable(f.bridge, f.ext, y, yc, page);
		f.bridge.extMessage(f.ext, helloWith([]));
		await flush();
		expect(f.ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
		await answerCapturedRpc(f.bridge, f.ext, f.ext.pending("detach")[0]!, { ok: true, result: {} });
	});
});

describe("RelayBridge undecided consumers and acquired cleanup", () => {
	const consumers: Array<{ consumer: "hello" | "hello-close-first" | "initial" | "helper" | "explicit" | "create" }> =
		(["hello", "hello-close-first", "initial", "helper", "explicit", "create"] as const).map(consumer => ({
			consumer,
		}));
	it.each(consumers)(
		"releases an acquisition whose last demand left before its answer ($consumer)",
		async ({ consumer }) => {
			const bridge = new RelayBridge({});
			const first = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(
				bridge,
				first,
				"chrome",
				consumer === "helper" || consumer === "create" ? [] : [current],
				[],
				"run-1",
			);
			await flush();
			const observer = new FakeCdpSocket();
			const observerConn = bridge.cdpConnected(observer);
			await flush();
			request(bridge, observerConn, "Target.setDiscoverTargets", { discover: true });
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			let ext = first;
			if (consumer === "hello" || consumer === "hello-close-first") {
				await attachPage(bridge, first, c, cc, 2, "chrome/run-1");
				if (consumer === "hello-close-first") {
					bridge.extClosed(first);
					await flush();
				}
				ext = new FakeExtSocket();
				await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
				await flush();
			} else if (consumer === "explicit") {
				request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
				await flush();
			} else {
				request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
				await flush();
				if (consumer === "create") {
					request(bridge, cc, "Target.createTarget", { url: current.url });
					await flush();
					const create = ext.pending("createTab")[0]!;
					bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: current }));
					await flush();
					await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: current } });
				} else if (consumer === "helper") {
					bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: current }));
					await flush();
				}
			}
			const a = ext.pending("attach");
			expect(a.map(rpc => rpc.tabId)).toEqual([2]);
			bridge.cdpClosed(cc);
			await flush();
			const departedAt = c.messages.length;
			expect(ext.pending("detach")).toEqual([]);
			await answerCapturedRpc(bridge, ext, a[0]!, { ok: true, result: {} });
			expect(c.messages.slice(departedAt).filter(message => message.method === "Target.attachedToTarget")).toEqual(
				[],
			);
			expect(ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(bridge, ext, ext.pending("detach")[0]!, { ok: true, result: {} });
			expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
		},
	);

	it.each([
		{ replacement: "unattempted" },
		{ replacement: "absent" },
		{ replacement: "failing" },
		{ replacement: "stale" },
	] as const)("releases a successful acquisition of an omitted object ($replacement)", async ({ replacement }) => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		const observer = new FakeCdpSocket();
		const observerConn = bridge.cdpConnected(observer);
		await flush();
		request(bridge, observerConn, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		const id = request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const a = ext.pending("attach")[0]!;
		bridge.extMessage(ext, helloWith([]));
		await flush();
		const currentB = { ...current, url: "https://example.com/replacement", title: "Replacement" };
		if (replacement !== "absent") {
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: currentB }));
			await flush();
		}
		const y = new FakeCdpSocket();
		const yc = bridge.cdpConnected(y);
		await flush();
		const yId =
			replacement === "failing" || replacement === "stale"
				? request(bridge, yc, "Target.attachToTarget", { targetId: targetId(2), flatten: true })
				: undefined;
		await flush();
		const b = ext.pending("attach").find(rpc => rpc.id !== a.id);
		if (replacement === "stale") {
			bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
			await flush();
		}
		const start = observer.messages.length;
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		expectCommandError(x, id);
		expectNoRetirementSince(observer, start);
		if (b) {
			expect(ext.pending("detach")).toEqual([]);
			await answerCapturedRpc(
				bridge,
				ext,
				b,
				replacement === "stale" ? { ok: true, result: {} } : { ok: false, error: "replacement refused" },
			);
			expectCommandError(y, yId!);
		}
		const detaches = ext.pending("detach");
		expect(detaches.map(rpc => rpc.tabId)).toEqual(replacement === "stale" ? [] : [2]);
		for (const rpc of detaches) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		expect(ext.rpcs("removeTab")).toEqual([]);
		const recovered = { ...currentB, url: "https://example.com/recovered" };
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: recovered }));
		await flush();
		const page = await attachPage(bridge, ext, y, yc, 2, "chrome/run-1");
		await expectPageUsable(bridge, ext, y, yc, page);
	});

	it("keeps an acquisition when a joined consumer leaves while another is still undecided", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 }), tab({ tabId: 1 })], [], "run-1");
		await flush();
		const y = new FakeCdpSocket();
		const yc = bridge.cdpConnected(y);
		await flush();
		const discover = request(bridge, yc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const config = [discover, request(bridge, yc, "Target.setAutoAttach", { autoAttach: true, flatten: true })];
		await flush();
		const a = ext.pending("attach").find(rpc => rpc.tabId === 2)!;
		const u = ext.pending("attach").find(rpc => rpc.tabId === 1)!;
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		expect(ext.rpcs("attach").filter(rpc => rpc.tabId === 2)).toEqual([a]);
		bridge.cdpClosed(xc);
		await flush();
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		expect(ext.pending("detach")).toEqual([]);
		await answerCapturedRpc(bridge, ext, u, { ok: true, result: {} });
		for (const id of config) expect(y.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
		expect(targetNotices(y, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
		expect(targetNotices(y, targetId(2), "Target.targetDestroyed")).toEqual([]);
		const page = await attachPage(bridge, ext, y, yc, 2, "chrome/run-1");
		await expectPageUsable(bridge, ext, y, yc, page);
	});

	it.each([{ case: "shortcut" }, { case: "omitted" }] as const)(
		"does not release an attachment that an undecided shortcut consumer holds ($case)",
		async ({ case: shape }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			const other = tab({ tabId: 1 });
			await connectInstanceEach(bridge, ext, "chrome", [current, other], [], "run-1");
			await flush();
			const x = new FakeCdpSocket();
			const xc = bridge.cdpConnected(x);
			await flush();
			const page = await attachPage(bridge, ext, x, xc, 2, "chrome/run-1");
			const y = new FakeCdpSocket();
			const yc = bridge.cdpConnected(y);
			await flush();
			const id = request(bridge, yc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
			await flush();
			const u = ext.pending("attach").find(rpc => rpc.tabId === 1)!;
			expect(ext.pending("attach").map(rpc => rpc.tabId)).toEqual([1]);
			request(bridge, xc, "Target.detachFromTarget", { sessionId: page });
			await flush();
			const early = ext.pending("detach");
			if (shape === "omitted") {
				bridge.extMessage(ext, helloWith([other]));
				await flush();
			}
			for (const rpc of early) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			await answerCapturedRpc(bridge, ext, u, { ok: true, result: {} });
			if (shape === "shortcut") {
				expect(early).toEqual([]);
				expect(targetNotices(y, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
				request(bridge, yc, "Target.detachFromTarget", { sessionId: automaticSession(y, 2) });
				await flush();
			} else {
				expect(targetNotices(y, targetId(2, "tab"), "Target.attachedToTarget")).toEqual([]);
			}
			expect(y.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toHaveLength(1);
			for (const rpc of ext.pending("detach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		},
	);

	it("keeps an obsolete acquisition when an unattached replacement requests release", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
		await flush();
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		const id = request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const a = ext.pending("attach")[0]!;
		bridge.extMessage(ext, helloWith([]));
		await flush();
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: tab({ tabId: 2, title: "Replacement" }) }));
		await flush();
		const y = new FakeCdpSocket();
		const yc = bridge.cdpConnected(y);
		await flush();
		const discover = request(bridge, yc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const config = [discover, request(bridge, yc, "Target.setAutoAttach", { autoAttach: true, flatten: true })];
		await flush();
		const b = ext.pending("attach").find(rpc => rpc.id !== a.id)!;
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		expectCommandError(x, id);
		expect(ext.pending("detach")).toEqual([]);
		await answerCapturedRpc(bridge, ext, b, { ok: false, error: "replacement refused" });
		for (const command of config)
			expect(y.messages.filter(message => message.id === command)).toEqual([{ id: command, result: {} }]);
		expect(y.attachedSessions()).toEqual([]);
		expect(bridge.listTargets()).toEqual([]);
		expect(ext.pending("detach").map(rpc => rpc.tabId)).toEqual([2]);
		await answerCapturedRpc(bridge, ext, ext.pending("detach")[0]!, { ok: true, result: {} });
	});

	it("keeps the undecided count after a create that waited and never joined", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		const created = tab({ tabId: 2 });
		const id = request(bridge, cc, "Target.createTarget", { url: created.url });
		await flush();
		const create = ext.pending("createTab")[0]!;
		bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: created }));
		await flush();
		await answerCapturedRpc(bridge, ext, ext.pending("attach")[0]!, { ok: true, result: {} });
		request(bridge, cc, "Target.detachFromTarget", { sessionId: automaticSession(c, 2) });
		await flush();
		await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: created } });
		const back = new FakeExtSocket();
		await connectInstanceEach(bridge, back, "chrome", [created], [2], "run-1");
		await flush();
		const unexpected = back.pending("attach");
		for (const rpc of unexpected) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
		expect(unexpected).toEqual([]);
		const close = back.pending("removeTab");
		expect(close.map(rpc => rpc.tabId)).toEqual([2]);
		await answerCapturedRpc(bridge, back, close[0]!, { ok: false, error: "dragging" });
		expectCommandError(c, id);
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		const xp = await attachPage(bridge, back, x, xc, 2, "chrome/run-1");
		bridge.cdpClosed(cc);
		await flush();
		// No hello here: the failed close's retry remains queued throughout this follow-up.
		bridge.extMessage(back, JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 41 }) }));
		await flush();
		const y = new FakeCdpSocket();
		const yc = bridge.cdpConnected(y);
		await flush();
		const config = request(bridge, yc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
		await flush();
		const u = back.pending("attach").find(rpc => rpc.tabId === 41)!;
		request(bridge, xc, "Target.detachFromTarget", { sessionId: xp });
		await flush();
		const early = back.pending("detach");
		for (const rpc of early) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
		await answerCapturedRpc(bridge, back, u, { ok: true, result: {} });
		expect(early).toEqual([]);
		expect(y.messages.filter(message => message.id === config)).toEqual([{ id: config, result: {} }]);
		expect(targetNotices(y, targetId(2, "tab"), "Target.attachedToTarget")).toHaveLength(1);
		request(bridge, yc, "Target.detachFromTarget", { sessionId: automaticSession(y, 2) });
		await flush();
		expect(back.pending("detach").filter(rpc => rpc.tabId === 2)).toHaveLength(1);
		for (const rpc of back.pending("detach")) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
	});
});

describe("RelayBridge acquired-candidate lifetimes", () => {
	it("consumes an obsolete candidate when another object's detach commits", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [], "run-1");
		await flush();
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		const id = request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const a = ext.pending("attach")[0]!;
		bridge.extMessage(ext, helloWith([]));
		await flush();
		const replacement = tab({ tabId: 2, title: "Replacement" });
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
		await flush();
		const y = new FakeCdpSocket();
		const yc = bridge.cdpConnected(y);
		await flush();
		const bId = request(bridge, yc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const b = ext.pending("attach").find(rpc => rpc.id !== a.id)!;
		await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
		const page = session(y, bId);
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		expectCommandError(x, id);
		expect(ext.pending("detach")).toEqual([]);
		request(bridge, yc, "Target.detachFromTarget", { sessionId: page });
		await flush();
		const detach = ext.pending("detach");
		expect(detach.map(rpc => rpc.tabId)).toEqual([2]);
		bridge.extMessage(
			ext,
			JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed", relayInitiated: true }),
		);
		await flush();
		await answerCapturedRpc(bridge, ext, detach[0]!, { ok: true, result: {} });
		bridge.extMessage(ext, helloWith([]));
		await flush();
		expect(ext.rpcs("detach")).toEqual(detach);
		expect(ext.rpcs("removeTab")).toEqual([]);
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
		await flush();
		const count = ext.rpcs("attach").length;
		const fresh = await attachPage(bridge, ext, y, yc, 2, "chrome/run-1");
		expect(ext.rpcs("attach").length).toBe(count + 1);
		await expectPageUsable(bridge, ext, y, yc, fresh);
	});

	// Corrected-head guards: no candidate implementation existed at S.
	it.each([{ shape: "a" }, { shape: "b" }, { shape: "c" }, { shape: "d" }] as const)(
		"consumes an obsolete candidate when Chrome ends the attachment ($shape)",
		async ({ shape }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const x = new FakeCdpSocket();
			const xc = bridge.cdpConnected(x);
			await flush();
			const id = request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			const a = ext.pending("attach")[0]!;
			bridge.extMessage(ext, helloWith([]));
			await flush();
			const y = new FakeCdpSocket();
			const yc = bridge.cdpConnected(y);
			await flush();
			let b: ExtRpc<"attach"> | undefined;
			let bId: number | undefined;
			if (shape !== "c") {
				bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, title: "Replacement" } }));
				await flush();
				bId = request(bridge, yc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
				await flush();
				b = ext.pending("attach").find(rpc => rpc.id !== a.id)!;
				if (shape === "d") await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
				await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
				if (shape === "a") await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
			}
			const page = bId === undefined ? undefined : session(y, bId);
			bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
			await flush();
			if (shape === "b" || shape === "c") await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
			expectCommandError(x, id);
			if (page) {
				expect(y.messages).toContainEqual(
					expect.objectContaining({ sessionId: page, method: "OMP.debuggerDetached" }),
				);
				expect(y.messages).toContainEqual(
					expect.objectContaining({
						method: "Target.detachedFromTarget",
						params: expect.objectContaining({ sessionId: page }),
					}),
				);
			}
			if (shape === "c") {
				bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: current }));
				await flush();
			}
			const targets = request(bridge, yc, "Target.getTargets");
			await flush();
			expect(y.messages.find(message => message.id === targets)).toMatchObject({
				result: { targetInfos: [expect.objectContaining({ targetId: targetId(2), attached: false })] },
			});
			bridge.extMessage(ext, helloWith([]));
			await flush();
			expect(ext.rpcs("detach")).toEqual([]);
			expect(ext.rpcs("removeTab")).toEqual([]);
		},
	);

	it.each([{ phase: "settled-acquisition" }, { phase: "switch-wait" }, { phase: "late-acquisition" }] as const)(
		"ends cleanup authority at explicit removal ($phase)",
		async ({ phase }) => {
			const { bridge, ext, current, observer, x, id, a, erroneous } = await runExplicitRemovalCleanup(phase);
			if (phase === "late-acquisition") expectCommandError(x, id);
			expect(erroneous).toEqual([]);
			const start = observer.messages.length;
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: current }));
			await flush();
			bridge.extMessage(ext, helloWith([current], [2]));
			await flush();
			expect(observer.messages.slice(start)).toEqual([]);
			expect(targetNotices(observer, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
			expect(bridge.listTargets()).toEqual([]);
			expect(ext.rpcs("attach")).toEqual([a]);
			expect(ext.rpcs("detach")).toEqual([]);
			expect(ext.rpcs("removeTab")).toEqual([]);
		},
	);

	it.each([{ ending: "release" }, { ending: "Chrome-detach" }] as const)(
		"keeps later acquisition cleanup independent of an older bound release ($ending)",
		async ({ ending }) => {
			const f = await boundRelease();
			await answerCapturedRpc(f.bridge, f.ext, f.detach, { ok: true, result: {} });
			f.bridge.extMessage(f.ext, helloWith([]));
			await flush();
			const current = { ...f.current, url: "https://example.com/current" };
			f.bridge.extMessage(f.ext, JSON.stringify({ t: "tabUpdated", tab: current }));
			await flush();
			const x = new FakeCdpSocket();
			const xc = f.bridge.cdpConnected(x);
			await flush();
			const id = request(f.bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			const a = f.ext.pending("attach")[0]!;
			await answerCapturedRpc(f.bridge, f.ext, a, { ok: true, result: {} });
			const page = session(x, id);
			if (ending === "release") request(f.bridge, xc, "Target.detachFromTarget", { sessionId: page });
			else f.bridge.extMessage(f.ext, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
			await flush();
			await answerSwitches(f.bridge, f.ext);
			const later = f.ext.pending("detach").filter(rpc => rpc.id !== f.detach.id);
			if (ending === "Chrome-detach") {
				for (const rpc of later) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
				expect(later).toEqual([]);
				expect(x.messages).toContainEqual(
					expect.objectContaining({ sessionId: page, method: "OMP.debuggerDetached" }),
				);
				return;
			}
			expect(later.map(rpc => rpc.tabId)).toEqual([2]);
			const targets = request(f.bridge, xc, "Target.getTargets");
			await flush();
			expect(x.messages.find(message => message.id === targets)).toMatchObject({
				result: { targetInfos: [expect.objectContaining({ attached: false, targetId: targetId(2) })] },
			});
			const before = f.ext.rpcs("attach").length;
			const freshId = request(f.bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			const early = f.ext.rpcs("attach").slice(before);
			f.bridge.extMessage(
				f.ext,
				JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed", relayInitiated: true }),
			);
			await flush();
			await answerCapturedRpc(f.bridge, f.ext, later[0]!, { ok: true, result: {} });
			const fresh = f.ext.rpcs("attach").slice(before);
			for (const rpc of fresh) await answerCapturedRpc(f.bridge, f.ext, rpc, { ok: true, result: {} });
			expect(early).toEqual([]);
			expect(fresh.map(rpc => rpc.tabId)).toEqual([2]);
			await expectPageUsable(f.bridge, f.ext, x, xc, session(x, freshId));
		},
	);

	it("retires a held acquisition before adopting a new run on the same socket", async () => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		const observer = new FakeCdpSocket();
		const observerConn = bridge.cdpConnected(observer);
		await flush();
		request(bridge, observerConn, "Target.setDiscoverTargets", { discover: true });
		await flush();
		const x = new FakeCdpSocket();
		const xc = bridge.cdpConnected(x);
		await flush();
		const page = await attachPage(bridge, ext, x, xc, 2, "chrome/run-1");
		bridge.extMessage(ext, helloWith([current], [2], "run-2"));
		await flush();
		expect(targetNotices(observer, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
		expect(targetNotices(observer, targetId(2, "tab"), "Target.targetDestroyed")).toHaveLength(1);
		expect(x.messages.filter(message => message.method === "Target.detachedFromTarget")).toEqual([
			expect.objectContaining({ params: expect.objectContaining({ sessionId: page }) }),
		]);
		expect(ext.rpcs("detach")).toEqual([]);
		expect(ext.rpcs("removeTab")).toEqual([]);
		await answerSwitches(bridge, ext);
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2, "page", "run-2") }));
	});

	// Candidate-bearing variants are K15, K17, S7-held-omitted and K14/omitted.
	// This inventory distinguishes their three public callers for a probe-only attachment,
	// which must not acquire a new cleanup obligation merely because it was observed.
	it.each([
		{ caller: "explicit tabRemoved" },
		{ caller: "run-change retirement" },
		{ caller: "snapshot omission" },
	] as const)("tab retirement sources ($caller)", async ({ caller }) => {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 2 })], [2], "run-1");
		await flush();
		await answerSwitches(bridge, ext);
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		if (caller === "explicit tabRemoved") bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
		else bridge.extMessage(ext, helloWith([], [], caller === "run-change retirement" ? "run-2" : "run-1"));
		await flush();
		expect(bridge.listTargets()).toEqual([]);
		expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
		expect(ext.rpcs("detach")).toEqual([]);
		expect(ext.rpcs("removeTab")).toEqual([]);
	});
});

describe("RelayBridge Runtime and grouping send authority", () => {
	const runtimeCuts: Array<{ cut: "run-change" | "omission" | "removal" | "native-detach" | "relay-release" }> = (
		["run-change", "omission", "removal", "native-detach", "relay-release"] as const
	).map(cut => ({ cut }));
	// The session-level Runtime.disable cell is the unchanged pipelined-disable guard.
	it.each(runtimeCuts)("does not send a Runtime enable leg from an obsolete cycle ($cut)", async ({ cut }) => {
		const {
			bridge,
			ext,
			current,
			c,
			cc,
			a,
			b,
			disables,
			obsolete,
			run: initialRun,
		} = await runObsoleteRuntimeCycle(cut);
		let run = initialRun;
		expect(disables).toHaveLength(1);
		expect(obsolete).toEqual([]);
		expectCommandError(c, a);
		expectCommandError(c, b);
		for (const rpc of ext.pending("detach")) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		if (cut === "removal") {
			run = "run-2";
			bridge.extMessage(ext, helloWith([current], [], run));
			await flush();
		}
		const freshPage = await attachPage(bridge, ext, c, cc, 2, `chrome/${run}`);
		const freshId = request(bridge, cc, "Runtime.enable", undefined, freshPage);
		await flush();
		const freshDisable = ext.pending("send").filter(rpc => rpc.method === "Runtime.disable");
		expect(freshDisable).toHaveLength(1);
		await answerCapturedRpc(bridge, ext, freshDisable[0]!, { ok: true, result: {} });
		const freshEnable = ext.pending("send").filter(rpc => rpc.method === "Runtime.enable");
		expect(freshEnable).toHaveLength(1);
		await answerCapturedRpc(bridge, ext, freshEnable[0]!, { ok: true, result: {} });
		expect(c.messages.filter(message => message.id === freshId)).toEqual([
			{ id: freshId, sessionId: freshPage, result: {} },
		]);
		await expectPageUsable(bridge, ext, c, cc, freshPage);
	});

	const deferredGroups: Array<{ case: "retired" | "mixed" | "all-retired"; retirement: "omission" | "run-change" }> = [
		{ case: "retired", retirement: "omission" },
		{ case: "mixed", retirement: "omission" },
		{ case: "all-retired", retirement: "omission" },
		{ case: "retired", retirement: "run-change" },
		{ case: "all-retired", retirement: "run-change" },
	];
	it.each(deferredGroups)(
		"drops retired entries from a deferred group batch ($case, $retirement)",
		async ({ case: shape, retirement }) => {
			const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
			const ext = new FakeExtSocket();
			const one = tab({ tabId: 1 });
			const two = tab({ tabId: 2 });
			const three = tab({ tabId: 3 });
			await connectInstanceEach(bridge, ext, "chrome", [one, two, three], [], "run-1");
			await flush();
			bridge.cdpConnected(new FakeCdpSocket(), targetId(1));
			await flush();
			const g1 = ext.pending("group")[0]!;
			bridge.cdpConnected(new FakeCdpSocket(), targetId(2));
			await flush();
			if (shape !== "retired") {
				bridge.cdpConnected(new FakeCdpSocket(), targetId(3));
				await flush();
			}
			const run = retirement === "run-change" ? "run-2" : "run-1";
			bridge.extMessage(ext, helloWith(shape === "mixed" ? [one, three] : [one], [], run));
			await flush();
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: two }));
			await flush();
			await answerCapturedRpc(bridge, ext, g1, { ok: false, error: "first group did not complete" });
			const queued = ext.pending("group");
			for (const rpc of queued) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: { grouped: {} } });
			expect(queued.map(rpc => rpc.tabIds)).toEqual(shape === "mixed" ? [[3]] : []);
			expect(ext.rpcs("ungroup")).toEqual([]);
			bridge.cdpConnected(new FakeCdpSocket(), targetId(2, "page", run));
			await flush();
			const fresh = ext.pending("group");
			expect(fresh.map(rpc => rpc.tabIds)).toEqual([[2]]);
			await answerCapturedRpc(bridge, ext, fresh[0]!, { ok: true, result: { grouped: { "2": 42 } } });
		},
	);

	it.each([{ retirement: "omission" }, { retirement: "run-change" }, { retirement: "explicit removal" }] as const)(
		"does not ungroup a recovered target from an obsolete group answer ($retirement)",
		async ({ retirement }) => {
			const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			bridge.cdpConnected(new FakeCdpSocket(), targetId(2));
			await flush();
			const group = ext.pending("group")[0]!;
			const replacement = { ...current, groupId: 77, title: "User group" };
			const run = retirement === "run-change" ? "run-2" : "run-1";
			if (retirement === "explicit removal") bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
			else {
				bridge.extMessage(ext, helloWith(retirement === "run-change" ? [replacement] : [], [], run));
				await flush();
				if (retirement === "omission")
					bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			}
			await flush();
			const groups = ext.rpcs("group");
			await answerCapturedRpc(bridge, ext, group, { ok: true, result: { grouped: { "2": 42 } } });
			const ungroup = ext.pending("ungroup");
			for (const rpc of ungroup) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expect(ungroup).toEqual([]);
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			if (retirement === "explicit removal") expect(bridge.listTargets()).toEqual([]);
			else {
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({ id: targetId(2, "page", run), title: replacement.title }),
				);
				bridge.cdpConnected(new FakeCdpSocket(), targetId(2, "page", run));
				await flush();
			}
			expect(ext.rpcs("group")).toEqual(groups);
		},
	);

	it.each([{ variant: "in-flight" }, { variant: "settled" }, { variant: "queued" }, { variant: "waiting" }] as const)(
		"retries wanted grouping after direct socket replacement loses its answer ($variant)",
		async ({ variant }) => {
			const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
			const ext = new FakeExtSocket();
			const one = tab({ tabId: 1 });
			const two = tab({ tabId: 2 });
			const opted = tab({ tabId: 3 });
			await connectInstanceEach(bridge, ext, "chrome", [one, two, opted], [], "run-1");
			await flush();
			// A genuine opt-out is established before replacement and must remain independent.
			bridge.cdpConnected(new FakeCdpSocket(), targetId(3));
			await flush();
			await answerCapturedRpc(bridge, ext, ext.pending("group")[0]!, { ok: true, result: { grouped: { "3": 42 } } });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...opted, groupId: 42 } }));
			await flush();
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: opted }));
			await flush();
			let socket = ext;
			let waited: ExtRpc<"group"> | undefined;
			let expected = [2];
			if (variant === "waiting") {
				const edge = new FakeExtSocket();
				await connectInstanceEach(bridge, edge, "edge", [tab({ tabId: 7 }), tab({ tabId: 8 })], [], "run-1");
				await flush();
				bridge.cdpConnected(new FakeCdpSocket(), pageId(7, "edge/run-1"));
				await flush();
				const g0 = edge.pending("group")[0]!;
				bridge.cdpConnected(new FakeCdpSocket(), pageId(8, "edge/run-1"));
				await flush();
				bridge.cdpConnected(new FakeCdpSocket(), targetId(2));
				await flush();
				await answerCapturedRpc(bridge, edge, g0, { ok: true, result: { grouped: {} } });
				waited = edge.pending("group").find(rpc => rpc.id !== g0.id)!;
				socket = edge;
			} else if (variant === "queued") {
				bridge.cdpConnected(new FakeCdpSocket(), targetId(1));
				await flush();
				waited = ext.pending("group")[0]!;
				bridge.cdpConnected(new FakeCdpSocket(), targetId(2));
				await flush();
				expected = [1, 2];
			} else {
				bridge.cdpConnected(new FakeCdpSocket(), targetId(2));
				await flush();
				waited = ext.pending("group")[0]!;
				if (variant === "settled")
					await answerCapturedRpc(bridge, ext, waited, { ok: true, result: { grouped: { "2": 42 } } });
			}
			const back = new FakeExtSocket();
			await connectInstanceEach(bridge, back, "chrome", [one, two, opted], [], "run-1");
			await flush();
			if (variant === "waiting" && waited)
				await answerCapturedRpc(bridge, socket, waited, { ok: true, result: { grouped: {} } });
			const requests = back.pending("group");
			for (const rpc of requests) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: { grouped: {} } });
			// A fresh drain may have queued a second sub-batch; settle it by its own id too.
			for (const rpc of back.pending("group"))
				await answerCapturedRpc(bridge, back, rpc, { ok: true, result: { grouped: {} } });
			expect(
				back
					.rpcs("group")
					.flatMap(rpc => rpc.tabIds)
					.sort(),
			).toEqual(expected);
			expect(back.rpcs("ungroup")).toEqual([]);
		},
	);
});

describe("RelayBridge queued owner authority and failure attribution", () => {
	it.each([{ path: "owner" }, { path: "owner-run-change" }, { path: "release" }] as const)(
		"does not repair a switch for an authority-refused queued command ($path)",
		async ({ path }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const x = new FakeCdpSocket();
			const xc = bridge.cdpConnected(x);
			await flush();
			const page = await attachPage(bridge, ext, x, xc, 2, "chrome/run-1");
			const predecessor = request(bridge, xc, FOCUS, { enabled: true }, page);
			await flush();
			const held = ext.pending("send").find(rpc => rpc.method === FOCUS)!;
			const id =
				path === "release"
					? undefined
					: request(bridge, xc, FOCUS, { enabled: false, testCommand: "obsolete-owner" }, page);
			await flush();
			if (path === "release") {
				bridge.cdpClosed(xc);
				await flush();
			}
			const run = path === "owner-run-change" ? "run-2" : "run-1";
			bridge.extMessage(ext, helloWith([], [], run));
			await flush();
			const replacement = { ...current, title: "Replacement" };
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const y = new FakeCdpSocket();
			const yc = bridge.cdpConnected(y);
			await flush();
			const yp = await attachPage(bridge, ext, y, yc, 2, `chrome/${run}`);
			const start = ext.rpcs("send").length;
			await answerCapturedRpc(bridge, ext, held, { ok: true, result: {} });
			const cross = ext
				.pending("send")
				.filter(rpc =>
					path === "release"
						? rpc.method === FOCUS && (rpc.tabId !== 2 || rpc.params?.enabled !== false)
						: rpc.params?.testCommand === "obsolete-owner",
				);
			for (const rpc of cross) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			await answerSwitches(bridge, ext);
			if (path === "release") {
				const heldDetaches = ext.pending("detach");
				for (const rpc of heldDetaches) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
				expect(heldDetaches).toEqual([]);
			}
			expect(cross).toEqual([]);
			if (id !== undefined) expectCommandError(x, id);
			if (path !== "release") expect(x.messages.filter(message => message.id === predecessor)).toHaveLength(1);
			const settled = ext.rpcs("send").length;
			bridge.extMessage(ext, helloWith([replacement], [2], run));
			await flush();
			expect(ext.rpcs("send").slice(settled)).toEqual([]);
			expect(
				ext
					.rpcs("send")
					.slice(start)
					.filter(rpc =>
						path === "release"
							? rpc.method === FOCUS && (rpc.tabId !== 2 || rpc.params?.enabled !== false)
							: rpc.params?.testCommand === "obsolete-owner",
					),
			).toEqual([]);
			await setSwitch(bridge, ext, yc, yp, FOCUS, true);
			expect(switchSends(ext, FOCUS).at(-1)).toBeTrue();
			await expectPageUsable(bridge, ext, y, yc, yp);
		},
	);

	it.each([{ peer: "sessionless/admitted" }, { peer: "sessionless/never-admitted" }] as const)(
		"reports the same loss text for an admitted request and a never-admitted one ($peer)",
		async ({ peer }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current]);
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome");
			await setSwitch(bridge, ext, cc, page, FOCUS, true);
			if (peer === "sessionless/never-admitted") {
				request(bridge, cc, FOCUS, { enabled: true, testCommand: "predecessor" }, page);
				await flush();
			}
			const id = request(bridge, cc, FOCUS, { enabled: false, testCommand: "lost-owner" }, page);
			await flush();
			const admitted = ext.rpcs("send").filter(rpc => rpc.params?.testCommand === "lost-owner");
			expect(admitted).toHaveLength(peer === "sessionless/admitted" ? 1 : 0);
			const back = new FakeExtSocket();
			await connectInstanceEach(bridge, back, "chrome", [current], [2]);
			await flush();
			const cross = back.pending("send").filter(rpc => rpc.params?.testCommand === "lost-owner");
			for (const rpc of cross) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			await answerSwitches(bridge, back);
			expect(cross).toEqual([]);
			expectCommandError(c, id, "relay extension socket lost: a new socket replaced it");
			await setSwitch(bridge, back, cc, page, FOCUS, true);
			await expectPageUsable(bridge, back, c, cc, page);
		},
	);

	it.each([{ entry: "owner" }, { entry: "offline-close" }, { entry: "Runtime" }] as const)(
		"keeps S's marks for an owner switch command while the socket is closed ($entry)",
		async ({ entry }) => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			await connectInstanceEach(bridge, ext, "chrome", [current]);
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome");
			if (entry === "owner") await setSwitch(bridge, ext, cc, page, FOCUS, true);
			bridge.extClosed(ext);
			await flush();
			const before = ext.messages.length;
			const id =
				entry === "offline-close"
					? request(bridge, cc, "Target.closeTarget", { targetId: targetId(2, "page", "") })
					: request(
							bridge,
							cc,
							entry === "Runtime" ? "Runtime.enable" : FOCUS,
							entry === "owner" ? { enabled: false } : undefined,
							page,
						);
			await flush();
			expectCommandError(c, id, "relay extension is not connected");
			expect(ext.messages).toHaveLength(before);
			const back = new FakeExtSocket();
			const replacement = entry === "offline-close" ? { ...current, url: "https://example.com/new-owner" } : current;
			await connectInstanceEach(bridge, back, "chrome", [replacement], [2]);
			await flush();
			if (entry === "owner") expect(switchSends(back, FOCUS)).toEqual([true]);
			if (entry === "offline-close") {
				expect(back.rpcs("removeTab")).toEqual([]);
				const fresh = await attachPage(bridge, back, c, cc, 2, "chrome");
				bridge.extMessage(back, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
				await flush();
				expect(c.messages).toContainEqual(
					expect.objectContaining({ sessionId: fresh, method: "OMP.debuggerDetached" }),
				);
			}
			await answerSwitches(bridge, back);
		},
	);

	const closeTriggers: Array<{ trigger: "late-create" | "departed-creator" | "refused-create" }> = (
		["late-create", "departed-creator", "refused-create"] as const
	).map(trigger => ({ trigger }));
	// Sessionless admitted-close loss reuses K6-close; no dropped old-socket result is injected.
	it.each(closeTriggers)("sets no close state for a refused close ($trigger)", async ({ trigger }) => {
		if (trigger === "late-create") jest.useFakeTimers();
		try {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			if (trigger === "refused-create") {
				request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
				await flush();
			}
			const id = request(bridge, cc, "Target.createTarget", { url: "https://example.com/original" });
			await flush();
			const create = ext.pending("createTab")[0]!;
			let attach: ExtRpc<"attach"> | undefined;
			if (trigger === "refused-create") {
				await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: tab({ tabId: 2 }) } });
				attach = ext.pending("attach")[0]!;
			} else if (trigger === "departed-creator") {
				bridge.cdpClosed(cc);
				await flush();
			} else {
				jest.advanceTimersByTime(20_000);
				await flush();
				expectCommandError(c, id);
			}
			const replacement = tab({ tabId: 2, url: "https://example.com/new-run" });
			bridge.extMessage(ext, helloWith([replacement], [2], "run-2"));
			await flush();
			await answerSwitches(bridge, ext);
			const d = new FakeCdpSocket();
			const dc = bridge.cdpConnected(d);
			await flush();
			const pageCommand = request(bridge, dc, "Target.attachToTarget", {
				targetId: targetId(2, "page", "run-2"),
				flatten: true,
			});
			await flush();
			const page = session(d, pageCommand);
			if (attach) expect(ext.pending("attach")).toEqual([attach]);
			if (attach) await answerCapturedRpc(bridge, ext, attach, { ok: false, error: "original refusal" });
			else await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: tab({ tabId: 2 }) } });
			const erroneous = ext.pending("removeTab");
			for (const rpc of erroneous) await answerCapturedRpc(bridge, ext, rpc, { ok: false, error: "stale close" });
			expect(erroneous).toEqual([]);
			if (trigger !== "departed-creator") expectCommandError(c, id);
			bridge.extMessage(ext, helloWith([replacement], [2], "run-2"));
			await flush();
			expect(ext.rpcs("removeTab")).toEqual([]);
			bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
			await flush();
			expect(d.messages).toContainEqual(
				expect.objectContaining({ sessionId: page, method: "OMP.debuggerDetached" }),
			);
		} finally {
			if (trigger === "late-create") jest.useRealTimers();
		}
	});

	it.each([{ chain: "replaced-then-closed" }, { chain: "closed-then-replaced" }] as const)(
		"keeps the first socket-loss cause after a second loss ($chain)",
		async ({ chain }) => {
			const f = await switchRelease();
			await recreateDuringRelease(f);
			await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
			const c = new FakeCdpSocket();
			const cc = f.bridge.cdpConnected(c);
			await flush();
			const id = request(f.bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			const back = new FakeExtSocket();
			if (chain === "closed-then-replaced") {
				f.bridge.extClosed(f.ext);
				await flush();
			}
			await connectInstanceEach(f.bridge, back, "chrome", [tab({ tabId: 2 })], [], "run-1");
			await flush();
			if (chain === "replaced-then-closed") {
				f.bridge.extClosed(back);
				await flush();
			}
			const cause = chain === "replaced-then-closed" ? "a new socket replaced it" : "it closed";
			const replies = c.messages.filter(message => message.id === id);
			expect(replies).toHaveLength(1);
			expect(replies[0]).toMatchObject({
				error: { message: expect.stringContaining(`relay extension socket lost: ${cause}`) },
			});
			expect(replies[0]).not.toHaveProperty("result");
		},
	);

	it("keeps S's release behaviour when the named-run socket is absent at commit", async () => {
		const f = await switchRelease();
		const sent = f.ext.messages.length;
		f.bridge.extClosed(f.ext);
		await flush();
		expect(f.ext.messages).toHaveLength(sent);
		expect(f.ext.rpcs("detach")).toEqual([]);
		const back = new FakeExtSocket();
		await connectInstanceEach(f.bridge, back, "chrome", [f.current], [2], "run-1");
		await flush();
		await answerSwitches(f.bridge, back);
		const id = request(f.bridge, f.conn, "Target.getTargets");
		await flush();
		expect(f.cdp.messages.find(message => message.id === id)).toMatchObject({
			result: { targetInfos: [expect.objectContaining({ attached: true, targetId: targetId(2) })] },
		});
		const attaches = back.rpcs("attach");
		const page = await attachPage(f.bridge, back, f.cdp, f.conn, 2, "chrome/run-1");
		expect(back.rpcs("attach")).toEqual(attaches);
		expect(back.rpcs("detach")).toEqual([]);
		await expectPageUsable(f.bridge, back, f.cdp, f.conn, page);
	});

	it.each([{ failure: "Chrome error" }, { failure: "timeout" }] as const)(
		"keeps the queued retry for an admitted close that fails ($failure)",
		async ({ failure }) => {
			if (failure === "timeout") jest.useFakeTimers();
			try {
				const { bridge, ext, current, c, id, close } = await runAdmittedCloseFailure(failure);
				expectCommandError(c, id);
				expect(ext.rpcs("removeTab")).toHaveLength(1);
				bridge.extMessage(ext, helloWith([current]));
				await flush();
				const retry = ext.rpcs("removeTab").filter(rpc => rpc.id !== close.id);
				expect(retry.map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, ext, retry[0]!, { ok: true, result: {} });
				bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
				await flush();
				expect(bridge.listTargets()).toEqual([]);
			} finally {
				if (failure === "timeout") jest.useRealTimers();
			}
		},
	);
});
/** A bridge whose updater records the ids it was asked about and resolves when the test says. */
function bridgeWithUpdater(group?: { title: string; color: string }): {
	bridge: RelayBridge;
	calls: string[];
	finish: (updated: boolean) => Promise<void>;
} {
	const calls: string[] = [];
	const pending: Array<(updated: boolean) => void> = [];
	const bridge = new RelayBridge({
		group,
		updateExtension: extensionId => {
			calls.push(extensionId);
			const { promise, resolve } = Promise.withResolvers<boolean>();
			pending.push(resolve);
			return promise;
		},
	});
	const finish = async (updated: boolean) => {
		for (const resolve of pending.splice(0)) resolve(updated);
		await flush();
	};
	return { bridge, calls, finish };
}

async function runCreateAnswerAfterRunChange(creator: "connected" | "departed", holds: "yes" | "no") {
	const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
	const ext = new FakeExtSocket();
	await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	const id = request(bridge, cc, "Target.createTarget", { url: "https://example.com/old" });
	await flush();
	const create = ext.pending("createTab")[0]!;
	if (creator === "departed") {
		bridge.cdpClosed(cc);
		await flush();
	}
	// Ungrouped, so a claim of run 2's target would be observable as a group request.
	const current = tab({ tabId: 9, url: "https://example.com/new-run" });
	bridge.extMessage(ext, helloWith(holds === "yes" ? [current] : [], [], "run-2"));
	await flush();
	const d = new FakeCdpSocket();
	const dc = bridge.cdpConnected(d);
	await flush();
	const page = holds === "yes" ? await attachPage(bridge, ext, d, dc, 9, "chrome/run-2") : undefined;
	const start = d.messages.length;
	const groups = ext.rpcs("group");
	await answerCapturedRpc(bridge, ext, create, {
		ok: true,
		result: { tab: tab({ tabId: 9, url: "https://example.com/old" }) },
	});
	const closes = ext.pending("removeTab");
	for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
	return { bridge, ext, c, id, d, dc, current, page, start, groups, closes };
}

async function runCreateAttachAfterRunChange(outcome: "success" | "refusal") {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
	await flush();
	const id = request(bridge, cc, "Target.createTarget", { url: "https://example.com/old" });
	await flush();
	await answerCapturedRpc(bridge, ext, ext.pending("createTab")[0]!, {
		ok: true,
		result: { tab: tab({ tabId: 2 }) },
	});
	const a = ext.pending("attach")[0]!;
	const current = tab({ tabId: 2, url: "https://example.com/new-run" });
	bridge.extMessage(ext, helloWith([current], [2], "run-2"));
	await flush();
	await answerSwitches(bridge, ext);
	const d = new FakeCdpSocket();
	const dc = bridge.cdpConnected(d);
	await flush();
	const pageCommand = request(bridge, dc, "Target.attachToTarget", {
		targetId: targetId(2, "page", "run-2"),
		flatten: true,
	});
	await flush();
	const page = session(d, pageCommand);
	const pendingBeforeAnswer = ext.pending("attach");
	const start = d.messages.length;
	await answerCapturedRpc(
		bridge,
		ext,
		a,
		outcome === "success" ? { ok: true, result: {} } : { ok: false, error: "old refusal" },
	);
	const closes = ext.pending("removeTab");
	for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
	return { bridge, ext, c, id, a, d, dc, page, pendingBeforeAnswer, start, closes };
}

async function runLateCreateRunChange() {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	const id = request(bridge, cc, "Target.createTarget", { url: "https://example.com/old" });
	await flush();
	const create = ext.pending("createTab")[0]!;
	jest.advanceTimersByTime(20_000);
	await flush();
	const replies = c.messages.filter(message => message.id === id);
	const current = tab({ tabId: 2, url: "https://example.com/new-run" });
	bridge.extMessage(ext, helloWith([current], [], "run-2"));
	await flush();
	const d = new FakeCdpSocket();
	const dc = bridge.cdpConnected(d);
	await flush();
	const page = await attachPage(bridge, ext, d, dc, 2, "chrome/run-2");
	const start = d.messages.length;
	await answerCapturedRpc(bridge, ext, create, {
		ok: true,
		result: { tab: tab({ tabId: 2, url: "https://example.com/old" }) },
	});
	const closes = ext.pending("removeTab");
	for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
	return { bridge, ext, c, id, replies, d, dc, page, start, closes };
}

async function runDiscardRevivalRetryAfterRunChange() {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const current = tab({ tabId: 2 });
	await connectInstanceEach(bridge, ext, "chrome", [], [], "run-1");
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
	await flush();
	bridge.extMessage(ext, JSON.stringify({ t: "tabCreated", tab: current }));
	await flush();
	const a = ext.pending("attach")[0]!;
	bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, discarded: true } }));
	await flush();
	bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: current }));
	await flush();
	const replacement = { ...current, url: "https://example.com/new-run" };
	bridge.extMessage(ext, helloWith([replacement], [], "run-2"));
	await flush();
	const b = ext.pending("attach").find(rpc => rpc.id !== a.id)!;
	await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
	const start = c.messages.length;
	await answerCapturedRpc(bridge, ext, a, { ok: false, error: "old attach failed" });
	const extra = ext.pending("attach");
	for (const rpc of extra) await answerCapturedRpc(bridge, ext, rpc, { ok: false, error: "obsolete retry" });
	return { bridge, ext, c, cc, a, b, start };
}

async function runDetachAfterSwitchWaitRunChange(identity: PeerIdentity) {
	const f = await switchRelease(identity);
	const back = identity === "named" ? f.ext : new FakeExtSocket();
	const run = identity === "named" ? "run-2" : "";
	const replacement = tab({ tabId: 2, url: "https://example.com/new-lifetime" });
	if (back !== f.ext) f.bridge.extConnected(back);
	await flush();
	f.bridge.extMessage(back, helloWith([replacement], [], run));
	await flush();
	const extra = back.pending("detach");
	for (const rpc of extra) await answerCapturedRpc(f.bridge, back, rpc, { ok: true, result: {} });
	const y = new FakeCdpSocket();
	const yc = f.bridge.cdpConnected(y);
	await flush();
	const page = await attachPage(f.bridge, back, y, yc, 2, run ? "chrome/run-2" : "chrome");
	if (identity === "named") await answerCapturedRpc(f.bridge, f.ext, f.reset, { ok: true, result: {} });
	const later = back.pending("detach");
	for (const rpc of later) await answerCapturedRpc(f.bridge, back, rpc, { ok: true, result: {} });
	return { f, back, y, yc, page, extra, later };
}

async function runCloseDirectReplacement(identity: PeerIdentity, recovery: "matching" | "changed-url" | "changed-run") {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const run = identity === "named" ? "run-1" : "";
	const current = tab({ tabId: 2 });
	await connectInstanceEach(bridge, ext, "chrome", [current], [], run);
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	const page = await attachPage(bridge, ext, c, cc, 2, run ? "chrome/run-1" : "chrome");
	const id = request(bridge, cc, "Target.closeTarget", { targetId: targetId(2, "page", run) });
	await flush();
	const initialCloseTabIds = ext.pending("removeTab").map(rpc => rpc.tabId);
	const back = new FakeExtSocket();
	const nextRun = recovery === "changed-run" ? "run-2" : run;
	const replacement = recovery === "changed-url" ? { ...current, url: "https://example.com/new-owner" } : current;
	await connectInstanceEach(bridge, back, "chrome", [replacement], [2], nextRun);
	await flush();
	return { bridge, ext, back, c, cc, page, id, initialCloseTabIds, nextRun, replacement };
}

async function runSwitchRepairOnDirectReplacement(path: "release" | "owner-command") {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const current = tab({ tabId: 2 });
	await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
	await flush();
	const x = new FakeCdpSocket();
	const xc = bridge.cdpConnected(x);
	await flush();
	const xp = await attachPage(bridge, ext, x, xc, 2, "chrome/run-1");
	await setSwitch(bridge, ext, xc, xp, FOCUS, true);
	const z = new FakeCdpSocket();
	const zc = bridge.cdpConnected(z);
	await flush();
	const zp = path === "release" ? await attachPage(bridge, ext, z, zc, 2, "chrome/run-1") : xp;
	const id =
		path === "release"
			? request(bridge, xc, "Target.detachFromTarget", { sessionId: xp })
			: request(bridge, xc, FOCUS, { enabled: false }, xp);
	await flush();
	const heldFocusSends = ext.pending("send").filter(rpc => rpc.method === FOCUS);
	const back = new FakeExtSocket();
	await connectInstanceEach(bridge, back, "chrome", [current], [2], "run-1");
	await flush();
	const repair = back.pending("send").filter(rpc => rpc.method === FOCUS);
	return { bridge, ext, back, x, xc, z, zc, xp, zp, id, heldFocusSends, repair };
}

async function runDiscardCancellationAcrossHello() {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const current = tab({ tabId: 2 });
	await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	const id = request(bridge, cc, "Target.setAutoAttach", { autoAttach: true, flatten: true });
	await flush();
	const a = ext.pending("attach")[0]!;
	bridge.extMessage(ext, helloWith([current]));
	await flush();
	bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, discarded: true } }));
	await flush();
	const repliesAfterDiscard = c.messages.filter(message => message.id === id);
	bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: current }));
	await flush();
	await answerCapturedRpc(bridge, ext, a, { ok: false, error: "cancelled old request" });
	const b = ext.pending("attach");
	return { bridge, ext, c, cc, id, repliesAfterDiscard, b };
}

async function runExplicitRemovalCleanup(phase: "settled-acquisition" | "switch-wait" | "late-acquisition") {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const current = tab({ tabId: 2 });
	await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
	await flush();
	const observer = new FakeCdpSocket();
	const observerConn = bridge.cdpConnected(observer);
	await flush();
	request(bridge, observerConn, "Target.setDiscoverTargets", { discover: true });
	await flush();
	const x = new FakeCdpSocket();
	const xc = bridge.cdpConnected(x);
	await flush();
	const id = request(bridge, xc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
	await flush();
	const a = ext.pending("attach")[0]!;
	let reset: ExtRpc<"send"> | undefined;
	if (phase !== "late-acquisition") {
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		if (phase === "switch-wait") {
			const page = session(x, id);
			await setSwitch(bridge, ext, xc, page, FOCUS, true);
			request(bridge, xc, "Target.detachFromTarget", { sessionId: page });
			await flush();
			reset = ext.pending("send").find(rpc => rpc.method === FOCUS)!;
		}
	}
	bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
	await flush();
	if (reset) await answerCapturedRpc(bridge, ext, reset, { ok: true, result: {} });
	if (phase === "late-acquisition") await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
	bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed" }));
	await flush();
	const erroneous = ext.pending("detach");
	for (const rpc of erroneous) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
	return { bridge, ext, current, observer, x, id, a, erroneous };
}

async function runObsoleteRuntimeCycle(cut: "run-change" | "omission" | "removal" | "native-detach" | "relay-release") {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const current = tab({ tabId: 2 });
	await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
	const a = request(bridge, cc, "Runtime.enable", undefined, page);
	await flush();
	const b = request(bridge, cc, "Runtime.enable", undefined, page);
	await flush();
	const disables = ext.pending("send").filter(rpc => rpc.method === "Runtime.disable");
	const disable = disables[0]!;
	let run = "run-1";
	if (cut === "run-change") {
		run = "run-2";
		bridge.extMessage(ext, helloWith([current], [], run));
	} else if (cut === "omission") {
		bridge.extMessage(ext, helloWith([]));
		await flush();
		bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...current, title: "Replacement" } }));
	} else if (cut === "removal") bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
	else if (cut === "native-detach")
		bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "replaced_with_devtools" }));
	else request(bridge, cc, "Target.detachFromTarget", { sessionId: page });
	await flush();
	await answerCapturedRpc(bridge, ext, disable, { ok: true, result: {} });
	const obsolete = ext.pending("send").filter(rpc => rpc.method === "Runtime.enable");
	for (const rpc of obsolete) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
	return { bridge, ext, current, c, cc, a, b, disables, obsolete, run };
}

async function runAdmittedCloseFailure(failure: "Chrome error" | "timeout") {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	const current = tab({ tabId: 2 });
	await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	const id = request(bridge, cc, "Target.closeTarget", { targetId: targetId(2) });
	await flush();
	const close = ext.pending("removeTab")[0]!;
	if (failure === "timeout") {
		jest.advanceTimersByTime(20_000);
		await flush();
	} else await answerCapturedRpc(bridge, ext, close, { ok: false, error: "dragging" });
	return { bridge, ext, current, c, id, close };
}

describe("RelayBridge physical-operation and send inventories", () => {
	// Complete 36-pair binding. A/D/C/W/P/U/R/G are the approved operation kinds.
	// A/A: B13 + K10-joined/K12; A/D: S1 + K1/K4/K5/K14; A/C: TL1-create/F6;
	// A/W: retained focus/chooser arbitration + K3; A/P: F3/B13/K10/K12;
	// A/U: retained updater attach guards + K10-update; D/D: K2/K2s;
	// D/C: inventory below; D/W: K3; D/P: K1-loss/K6; D/U: K9;
	// C/C: K8; C/W: below; C/P: K6-close/F6-queue; C/U: retained queued-close update;
	// W/W: retained two-session arbitration; W/P: K7/K11; W/U: K9 + retained update blockers;
	// P/P: K13/F5/B12; P/U: retained update adoption + K6-close/K7; U/U: retained update-once/post-write guards;
	// R/R: joined Runtime commands in SA2; R/A and R/D: SA2/native-detach and relay-release;
	// R/C: SA2/removal and omission; R/W: below; R/P: SA2/run-change;
	// R/U: update inventory in self-update; R/G: below; G/G: SA3;
	// G/A and G/D: below; G/C: SA4; G/W: below; G/P: SA5; G/U: self-update inventory.
	// Dedicated causal schedules and retained guards are not registered a second time.
	const independentPairs: Array<{
		pair: "R/W" | "R/G" | "G/A" | "G/D" | "G/W" | "D/C" | "C/W";
		order: "forward" | "reverse";
	}> = (["R/W", "R/G", "G/A", "G/D", "G/W", "D/C", "C/W"] as const).flatMap(pair =>
		(["forward", "reverse"] as const).map(order => ({ pair, order })),
	);
	it.each(independentPairs)("same-key physical operations ($pair, $order)", async ({ pair, order }) => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [current], [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		let page = pair === "G/A" ? undefined : await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
		const [first, second] = pair.split("/");
		const kinds = order === "forward" ? [first!, second!] : [second!, first!];
		const commands: Array<{ kind: string; id: number }> = [];
		for (const kind of kinds) {
			if (kind === "G") {
				bridge.cdpConnected(new FakeCdpSocket(), targetId(2));
			} else if (kind === "A") {
				commands.push({
					kind,
					id: request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true }),
				});
			} else if (kind === "R") {
				commands.push({ kind, id: request(bridge, cc, "Runtime.enable", undefined, page) });
			} else if (kind === "W") {
				commands.push({ kind, id: request(bridge, cc, FOCUS, { enabled: true }, page) });
			} else if (kind === "D") {
				commands.push({ kind, id: request(bridge, cc, "Target.detachFromTarget", { sessionId: page }) });
			} else {
				commands.push({ kind, id: request(bridge, cc, "Target.closeTarget", { targetId: targetId(2) }) });
			}
			await flush();
		}
		if (pair === "D/C") {
			bridge.extMessage(
				ext,
				JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed", relayInitiated: true }),
			);
			await flush();
		}
		if (pair === "C/W" || pair === "D/C") {
			bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
			await flush();
		}
		const pending = ext.messages.filter(
			(message): message is ExtRpc<RelayRpcRequest["op"]> =>
				message.t === "rpc" && ext.pending(message.op).some(rpc => rpc.id === message.id),
		);
		expect(pending).toHaveLength(2);
		for (const rpc of order === "forward" ? pending : [...pending].reverse()) {
			await answerCapturedRpc(bridge, ext, rpc, {
				ok: true,
				result: rpc.op === "group" ? { grouped: { "2": 42 } } : {},
			});
		}
		if (pair.startsWith("R/")) {
			const leg = ext.pending("send").filter(rpc => rpc.method === "Runtime.enable");
			expect(leg).toHaveLength(1);
			await answerCapturedRpc(bridge, ext, leg[0]!, { ok: true, result: {} });
		}
		for (const command of commands) {
			const replies = c.messages.filter(message => message.id === command.id);
			expect(replies).toHaveLength(1);
			expect(replies[0]).toHaveProperty("result");
			if (command.kind === "A") page = session(c, command.id);
		}
		if (pair.includes("G")) expect(ext.rpcs("group").map(rpc => rpc.tabIds)).toEqual([[2]]);
		if (pair === "C/W" || pair === "D/C") {
			expect(bridge.listTargets()).toEqual([]);
			expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
			expect(c.messages.filter(message => message.method === "OMP.debuggerDetached")).toEqual([]);
			expect(ext.rpcs("attach")).toHaveLength(1);
		} else if (pair === "G/D") {
			expect(ext.rpcs("detach").map(rpc => rpc.tabId)).toEqual([2]);
			expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
		} else {
			expect(ext.rpcs("detach")).toEqual([]);
			await expectPageUsable(bridge, ext, c, cc, page!);
		}
	});

	// SA1 walks the synchronous guards, the throwing-send hook cleanup, and every entry assigned to SA1
	// in table v10's "Authority inheritance and bounded entries" table (reusing dedicated schedules through
	// shared helpers where applicable). Additional async sites bind dedicated rows: CS1 -> SA2; CS4 -> SA6/SA7;
	// CS7 -> SA4; CS8 -> SA3/SA5; CS11 -> S1/S4 and their changed-run rows. The nine keyed release triggers
	// bind V2, K10, B13 2a, N1, V8, B13 5a, K14, B13 S3 and the retained last-client cleanup respectively.
	const currentSites: Array<{
		site:
			| "CS6 activate"
			| "CS12 download"
			| "CS13 explicit close"
			| "CS13 hello drain"
			| "CS5 reconnect child"
			| "throwing send"
			| "CS10 queued RUN invalidation"
			| "CS2/CS3 Runtime leg 2 and #send"
			| "CS13 S:1572 late create"
			| "CS13 S:1592 departed creator"
			| "S:1600/S:1602 created-tab attach and cleanup"
			| "CS9 release"
			| "CS13 sixth post-rejection drain"
			| "S:873 hello reattach continuation"
			| "S:2268 discard/revival retry"
			| "CS10 replacement switch repair";
		firstFailureAtS: string;
	}> = [
		{
			site: "CS6 activate",
			firstFailureAtS: "guard, passes at S (no await between S:1624-1627 capture and S:1628 activateTab send)",
		},
		{
			site: "CS12 download",
			firstFailureAtS: "guard, passes at S (no await between S:1315 capture and S:2347 findDownload send)",
		},
		{
			site: "CS13 explicit close",
			firstFailureAtS: "guard, passes at S (no await between S:1614-1620 capture and S:2415 removeTab send)",
		},
		{
			site: "CS13 hello drain",
			firstFailureAtS: "guard, passes at S (no await between S:885-886 drain capture and S:2415 removeTab send)",
		},
		{
			site: "CS5 reconnect child",
			firstFailureAtS:
				"guard, passes at S (bounded child captures connected instance after S:1559-1560 before S:1570 createTab send)",
		},
		{
			site: "throwing send",
			// Predicted result at S: S:2377-2396 creates the timeout and inserts the pending RPC entry before
			// inst.socket.send throws without cleanup, leaving both behind. The entry blocks the idle
			// updateExtension, so the updater assertion fails first. The timer assertion after it carries a
			// leaked timer: a timer-only leak (entry cleaned, timer kept) passes the updater assertion and fails there.
			firstFailureAtS:
				"S:2377-2396 leaves pending RPC entry and timer after socket.send throws, blocking idle updateExtension (updater assertion fails first); a timer-only leak (entry cleaned, timer kept) fails first at the timer assertion: an RPC timer not passed to clearTimeout by the time its request's error settled",
		},
		{
			site: "CS10 queued RUN invalidation",
			firstFailureAtS: "guard, passes at S (corrected-head invalidation guard; S7-run carries S:2107 detach)",
		},
		{
			site: "CS2/CS3 Runtime leg 2 and #send",
			firstFailureAtS: "S:1230 through #send at S:1248 sends Runtime.enable for stale tabId 2 into run-2",
		},
		{
			site: "CS13 S:1572 late create",
			firstFailureAtS: "S:1572 through #closeTab at S:2415 sends removeTab for stale tabId 2 into run-2",
		},
		{
			site: "CS13 S:1592 departed creator",
			firstFailureAtS: "S:1592 through #closeTab at S:2415 sends removeTab for stale tabId 9 into run-2",
		},
		{
			site: "S:1600/S:1602 created-tab attach and cleanup",
			firstFailureAtS: "S:1602 after S:1600 attach refusal sends removeTab at S:2415 for stale tabId 2 into run-2",
		},
		{
			site: "CS9 release",
			firstFailureAtS: "S:2107 sends detach for stale tabId 2 into run-2 (and after explicit tabRemoved)",
		},
		{
			site: "CS13 sixth post-rejection drain",
			firstFailureAtS:
				"S:882-887 drains before S:2416-2419 queues closeOnHello and S lacks the post-rejection replacement drain, so replacement socket sends no removeTab retry for tabId 2",
		},
		{
			site: "S:873 hello reattach continuation",
			firstFailureAtS:
				"S:873 through #sendSwitch at S:2182 sends Emulation.setFocusEmulationEnabled for stale tabId 2 to the replacement tab",
		},
		{
			site: "S:2268 discard/revival retry",
			firstFailureAtS: "S:2268 through #attach at S:2241 sends a retry attach for stale tabId 2 into run-2",
		},
		{
			site: "CS10 replacement switch repair",
			firstFailureAtS:
				"S:859-864 reads unsettledSwitches before S:776 rejection settles S:2183/S:1145, so replacement hello sends no Emulation.setFocusEmulationEnabled repair for tabId 2",
		},
	];
	/** bridge.ts `RPC_TIMEOUT_MS`: the deadline `#rpc` registers for both throwing requests of the cell below. */
	const RPC_TIMEOUT_MS = 20_000;
	/**
	 * Spy on the installed `setTimeout` and `clearTimeout`, which the fake clock drives once `jest.useFakeTimers()` ran
	 * (bun keeps the same global functions). Every handle passed to `clearTimeout` is recorded. Between `arm(request)`
	 * and `settled()` each timer created is recorded with its delay; `settled()` then notes in `observed`, for the RPC
	 * deadlines among them (delay {@link RPC_TIMEOUT_MS}), how many there were and how many had not reached
	 * `clearTimeout` by then. `restore` puts the spied functions back once; call it before `jest.useRealTimers()`.
	 */
	function spyOnRequestTimers() {
		const spiedSetTimeout = globalThis.setTimeout;
		const spiedClearTimeout = globalThis.clearTimeout;
		const cleared = new Set<unknown>();
		const observed: Array<{ request: string; rpcTimers: number; uncleared: number }> = [];
		let armed: { request: string; created: Array<{ handle: unknown; delay: unknown }> } | undefined;
		let restored = false;
		globalThis.setTimeout = ((handler: () => void, delay?: number, ...args: unknown[]) => {
			const handle = spiedSetTimeout(handler, delay, ...args);
			armed?.created.push({ handle, delay });
			return handle;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
			cleared.add(handle);
			spiedClearTimeout(handle);
		}) as typeof clearTimeout;
		return {
			observed,
			arm(request: string): void {
				armed = { request, created: [] };
			},
			settled(): void {
				if (!armed) throw new Error("settled() without arm()");
				const rpc = armed.created.filter(timer => timer.delay === RPC_TIMEOUT_MS);
				const uncleared = rpc.filter(timer => !cleared.has(timer.handle)).length;
				observed.push({ request: armed.request, rpcTimers: rpc.length, uncleared });
				armed = undefined;
			},
			restore(): void {
				if (restored) return;
				restored = true;
				globalThis.setTimeout = spiedSetTimeout;
				globalThis.clearTimeout = spiedClearTimeout;
			},
		};
	}
	it.each(currentSites)("sends only with current authority ($site)", async ({ site }) => {
		if (site === "throwing send") {
			// Contract: when socket.send throws after hook admission, clear the timer and pending entry,
			// reject, and leave no phantom committed record. At S:2377-2396 the pending entry and timer leak,
			// so idle updateExtension stays blocked and the abandoned timer rejects later.
			jest.useFakeTimers();
			const timers = spyOnRequestTimers();
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => {
				unhandled.push(reason);
			};
			process.on("unhandledRejection", onUnhandled);
			try {
				const extensionId = "abcdefghijklmnopabcdefghijklmnop";
				const { bridge, calls, finish } = bridgeWithUpdater();
				const ext = new FakeExtSocket();
				const current = tab({ tabId: 2 });
				const c = new FakeCdpSocket();
				const cc = bridge.cdpConnected(c);
				await flush();
				bridge.extConnected(ext, extensionId);
				await flush();
				bridge.extMessage(ext, helloFrame([current], [], "run-1", { ompVersion: "18.6.1", reloadProtocol: 1 }));
				await flush();
				expect(calls).toEqual([]);
				const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
				const initialAttaches = ext.rpcs("attach").length;
				ext.throwNextSend = new Error("native socket send failed");
				timers.arm("Page.enable");
				const cmdId = request(bridge, cc, "Page.enable", undefined, page);
				await flush();
				expectCommandError(c, cmdId, "native socket send failed");
				timers.settled();
				const repliesAfterCmd = c.messages.filter(message => message.id === cmdId);
				ext.throwNextSend = new Error("native socket send failed");
				timers.arm("Target.detachFromTarget");
				const detachId = request(bridge, cc, "Target.detachFromTarget", { sessionId: page });
				await flush();
				expect(c.messages.filter(message => message.id === detachId)).toEqual([{ id: detachId, result: {} }]);
				// The committed detach swallows its error (S:2109); its rejection has settled within the drain above.
				timers.settled();
				bridge.cdpClosed(cc);
				await flush();
				// Idle update must not be blocked by a leaked pending RPC entry from the throwing sends.
				expect(calls).toEqual([extensionId]);
				// Only each request's RPC deadline (delay RPC_TIMEOUT_MS) is asserted on. Ignored: timers created outside
				// the two recorded windows (setup's attach RPC, the later fresh operation) and any other timer inside them
				// with another delay. None is the throwing request's own deadline: S's other timers are the late-result
				// expiry (LATE_RPC_KEEP_MS, armed only when a timed-out request has a late-result handler), the
				// reconnect wait (AFFINE_RECONNECT_WAIT_MS, new tabs only) and the detach-report wait (Bun.sleep, not
				// setTimeout). Vacuity guard: each throwing request registered its RPC deadline inside its window.
				expect(timers.observed.map(({ request, rpcTimers }) => ({ request, registered: rpcTimers > 0 }))).toEqual([
					{ request: "Page.enable", registered: true },
					{ request: "Target.detachFromTarget", registered: true },
				]);
				// This assertion carries the timer leak: an RPC deadline that had not reached clearTimeout by the time its
				// request's error settled stays armed after the request failed. Advancing the clock cannot show it once
				// the entry is gone: the timeout deletes an absent entry and rejects an already-rejected promise.
				expect(timers.observed.map(({ request, uncleared }) => ({ request, uncleared }))).toEqual([
					{ request: "Page.enable", uncleared: 0 },
					{ request: "Target.detachFromTarget", uncleared: 0 },
				]);
				await finish(false);
				const sendsBeforeTimeout = ext.rpcs("send").length;
				jest.advanceTimersByTime(25_000);
				await flush();
				// One real macrotask before `unhandled` is read, so a rejection the advance left unhandled is reported
				// while this cell still runs.
				timers.restore();
				jest.useRealTimers();
				const macrotask = Promise.withResolvers<void>();
				setImmediate(macrotask.resolve);
				await macrotask.promise;
				expect(unhandled).toEqual([]);
				expect(c.messages.filter(message => message.id === cmdId)).toEqual(repliesAfterCmd);
				expect(ext.rpcs("attach")).toHaveLength(initialAttaches);
				expect(ext.rpcs("detach")).toEqual([]);
				expect(ext.rpcs("send")).toHaveLength(sendsBeforeTimeout);
				const d = new FakeCdpSocket();
				const dc = bridge.cdpConnected(d);
				await flush();
				const id = request(bridge, dc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
				await flush();
				const attach = ext.pending("attach");
				expect(attach.map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, ext, attach[0]!, { ok: true, result: {} });
				await expectPageUsable(bridge, ext, d, dc, session(d, id));
			} finally {
				timers.restore();
				process.off("unhandledRejection", onUnhandled);
				jest.useRealTimers();
			}
			return;
		}
		if (site === "CS2/CS3 Runtime leg 2 and #send") {
			const { bridge, ext, c, cc, a, b, obsolete, run } = await runObsoleteRuntimeCycle("run-change");
			expect(obsolete).toEqual([]);
			expectCommandError(c, a);
			expectCommandError(c, b);
			const freshPage = await attachPage(bridge, ext, c, cc, 2, `chrome/${run}`);
			const freshId = request(bridge, cc, "Runtime.enable", undefined, freshPage);
			await flush();
			const freshDisable = ext.pending("send").filter(rpc => rpc.method === "Runtime.disable");
			expect(freshDisable).toHaveLength(1);
			await answerCapturedRpc(bridge, ext, freshDisable[0]!, { ok: true, result: {} });
			const freshEnable = ext.pending("send").filter(rpc => rpc.method === "Runtime.enable");
			expect(freshEnable).toHaveLength(1);
			await answerCapturedRpc(bridge, ext, freshEnable[0]!, { ok: true, result: {} });
			expect(c.messages.filter(message => message.id === freshId)).toEqual([
				{ id: freshId, sessionId: freshPage, result: {} },
			]);
			await expectPageUsable(bridge, ext, c, cc, freshPage);
			return;
		}
		if (site === "CS13 S:1572 late create") {
			jest.useFakeTimers();
			try {
				const { bridge, ext, c, id, replies, d, dc, page, start, closes } = await runLateCreateRunChange();
				expect(closes).toEqual([]);
				expectCommandError(c, id);
				expect(c.messages.filter(message => message.id === id)).toEqual(replies);
				expectNoRetirementSince(d, start);
				await expectPageUsable(bridge, ext, d, dc, page);
			} finally {
				jest.useRealTimers();
			}
			return;
		}
		if (site === "CS13 S:1592 departed creator") {
			const { bridge, ext, c, id, d, dc, page, start, closes } = await runCreateAnswerAfterRunChange(
				"departed",
				"yes",
			);
			expect(closes).toEqual([]);
			expect(c.messages.filter(message => message.id === id)).toEqual([]);
			expectNoRetirementSince(d, start);
			await expectPageUsable(bridge, ext, d, dc, page!, 9);
			return;
		}
		if (site === "S:1600/S:1602 created-tab attach and cleanup") {
			for (const outcome of ["refusal", "success"] as const) {
				const { bridge, ext, c, id, d, dc, page, start, closes } = await runCreateAttachAfterRunChange(outcome);
				expect(closes).toEqual([]);
				expectCommandError(c, id);
				expectNoRetirementSince(d, start);
				expect(ext.rpcs("detach")).toEqual([]);
				await expectPageUsable(bridge, ext, d, dc, page);
			}
			return;
		}
		if (site === "CS9 release") {
			const { f, back, y, yc, page, extra, later } = await runDetachAfterSwitchWaitRunChange("named");
			expect([...extra, ...later]).toEqual([]);
			expect(back.rpcs("removeTab")).toEqual([]);
			await expectPageUsable(f.bridge, back, y, yc, page);
			const removed = await runExplicitRemovalCleanup("switch-wait");
			expect(removed.erroneous).toEqual([]);
			expect(removed.ext.rpcs("detach")).toEqual([]);
			return;
		}
		if (site === "CS13 sixth post-rejection drain") {
			const matching = await runCloseDirectReplacement("named", "matching");
			expectCommandError(matching.c, matching.id);
			const retry = matching.back.pending("removeTab");
			expect(retry.map(rpc => rpc.tabId)).toEqual([2]);
			matching.bridge.extMessage(
				matching.back,
				JSON.stringify({ t: "detached", tabId: 2, reason: "target_closed" }),
			);
			await flush();
			await answerCapturedRpc(matching.bridge, matching.back, retry[0]!, { ok: true, result: {} });
			matching.bridge.extMessage(matching.back, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
			await flush();
			expect(matching.bridge.listTargets()).toEqual([]);
			const changedRun = await runCloseDirectReplacement("named", "changed-run");
			expectCommandError(changedRun.c, changedRun.id);
			expect(changedRun.back.rpcs("removeTab")).toEqual([]);
			await answerSwitches(changedRun.bridge, changedRun.back);
			const fresh = await attachPage(
				changedRun.bridge,
				changedRun.back,
				changedRun.c,
				changedRun.cc,
				2,
				"chrome/run-2",
			);
			await expectPageUsable(changedRun.bridge, changedRun.back, changedRun.c, changedRun.cc, fresh);
			const failed = await runAdmittedCloseFailure("Chrome error");
			expectCommandError(failed.c, failed.id);
			expect(failed.ext.rpcs("removeTab")).toHaveLength(1);
			failed.bridge.extMessage(failed.ext, helloWith([failed.current]));
			await flush();
			const helloRetry = failed.ext.rpcs("removeTab").filter(rpc => rpc.id !== failed.close.id);
			expect(helloRetry.map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(failed.bridge, failed.ext, helloRetry[0]!, { ok: true, result: {} });
			failed.bridge.extMessage(failed.ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
			await flush();
			expect(failed.bridge.listTargets()).toEqual([]);
			return;
		}
		if (site === "S:873 hello reattach continuation") {
			// Compact SA1-only schedule (B13 1a answers oldAttach with failure to test S:869 #onTabDetached,
			// whereas S:873 runs on oldAttach success with a held switch).
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const original = tab({ tabId: 2, url: "https://example.com/original" });
			await connectInstanceEach(bridge, ext, "chrome", [original], [], "run-1");
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
			await setSwitch(bridge, ext, cc, page, FOCUS, true);
			bridge.extMessage(ext, helloWith([original], []));
			await flush();
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2)!;
			bridge.extMessage(ext, helloWith([]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const d = new FakeCdpSocket();
			const dc = bridge.cdpConnected(d);
			await flush();
			const dAttachId = request(bridge, dc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			const b = ext.pending("attach").find(rpc => rpc.id !== oldAttach.id)!;
			await answerCapturedRpc(bridge, ext, b, { ok: true, result: {} });
			const fresh = session(d, dAttachId);
			await setSwitch(bridge, ext, dc, fresh, FOCUS, true);
			const before = ext.rpcs("send").length;
			const start = d.messages.length;
			await answerCapturedRpc(bridge, ext, oldAttach, { ok: true, result: {} });
			const obsolete = ext.pending("send");
			for (const rpc of obsolete) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expect(ext.rpcs("send").slice(before)).toEqual([]);
			expectNoRetirementSince(d, start);
			expect(ext.rpcs("detach")).toEqual([]);
			await expectPageUsable(bridge, ext, d, dc, fresh);
			return;
		}
		if (site === "S:2268 discard/revival retry") {
			const { bridge, ext, c, cc, a, b, start } = await runDiscardRevivalRetryAfterRunChange();
			expect(ext.rpcs("attach").map(rpc => rpc.id)).toEqual([a.id, b.id]);
			expectNoRetirementSince(c, start);
			expect(ext.rpcs("detach")).toEqual([]);
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-2");
			await expectPageUsable(bridge, ext, c, cc, page);
			const revived = await runDiscardCancellationAcrossHello();
			expect(revived.b.map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(revived.bridge, revived.ext, revived.b[0]!, { ok: true, result: {} });
			const revivedPage = await attachPage(revived.bridge, revived.ext, revived.c, revived.cc, 2, "chrome/run-1");
			await expectPageUsable(revived.bridge, revived.ext, revived.c, revived.cc, revivedPage);
			return;
		}
		if (site === "CS10 replacement switch repair") {
			for (const path of ["release", "owner-command"] as const) {
				const { bridge, back, x, xc, z, zc, zp, id, repair } = await runSwitchRepairOnDirectReplacement(path);
				expect(repair.map(rpc => rpc.params?.enabled)).toEqual([path === "owner-command"]);
				await answerCapturedRpc(bridge, back, repair[0]!, { ok: true, result: {} });
				if (path === "owner-command")
					expectCommandError(x, id, "relay extension socket lost: a new socket replaced it");
				else expect(x.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
				const liveConn = path === "release" ? zc : xc;
				const liveCdp = path === "release" ? z : x;
				await expectPageUsable(bridge, back, liveCdp, liveConn, zp);
			}
			return;
		}
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		const current = tab({ tabId: 2 });
		bridge.extConnected(ext);
		await flush();
		bridge.extMessage(ext, helloFrame([current], [], "run-1", { downloadsProtocol: 1 }));
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		if (site === "CS6 activate") {
			const id = request(bridge, cc, "Target.activateTarget", { targetId: targetId(2) });
			await flush();
			expect(ext.pending("activateTab").map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(bridge, ext, ext.pending("activateTab")[0]!, { ok: true, result: {} });
			expect(c.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
		} else if (site === "CS12 download") {
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
			const id = request(bridge, cc, "OMP.downloadPath", { guid: "inventory-download" }, page);
			await flush();
			expect(ext.pending("findDownload").map(rpc => rpc.guid)).toEqual(["inventory-download"]);
			await answerCapturedRpc(bridge, ext, ext.pending("findDownload")[0]!, {
				ok: true,
				result: { filename: "/downloads/real.csv", state: "complete" },
			});
			expect(c.messages.filter(message => message.id === id)).toEqual([
				{ id, sessionId: page, result: { filePath: "/downloads/real.csv" } },
			]);
		} else if (site === "CS13 explicit close" || site === "CS13 hello drain") {
			if (site === "CS13 hello drain") {
				bridge.extClosed(ext);
				await flush();
			}
			const id = request(bridge, cc, "Target.closeTarget", { targetId: targetId(2) });
			await flush();
			if (site === "CS13 hello drain") {
				expectCommandError(c, id, "relay extension is not connected");
				bridge.extMessage(ext, helloWith([current]));
				await flush();
			}
			const close = ext.pending("removeTab");
			expect(close.map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(bridge, ext, close[0]!, { ok: true, result: {} });
			bridge.extMessage(ext, JSON.stringify({ t: "tabRemoved", tabId: 2 }));
			await flush();
			expect(bridge.listTargets()).toEqual([]);
		} else if (site === "CS5 reconnect child") {
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
			bridge.extClosed(ext);
			await flush();
			const id = request(bridge, cc, "Target.createTarget", { url: current.url, nearTargetId: targetId(2) });
			await flush();
			expect(ext.rpcs("createTab")).toEqual([]);
			const back = new FakeExtSocket();
			await connectInstanceEach(bridge, back, "chrome", [current], [2], "run-1");
			await flush();
			const create = back.pending("createTab");
			expect(create).toHaveLength(1);
			await answerCapturedRpc(bridge, back, create[0]!, { ok: true, result: { tab: tab({ tabId: 9 }) } });
			expect(c.messages.filter(message => message.id === id)).toEqual([{ id, result: { targetId: targetId(9) } }]);
			await expectPageUsable(bridge, back, c, cc, page);
		} else {
			const page = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
			await setSwitch(bridge, ext, cc, page, FOCUS, true);
			request(bridge, cc, FOCUS, { enabled: false, testCommand: "old-tail" }, page);
			await flush();
			request(bridge, cc, "Target.detachFromTarget", { sessionId: page });
			await flush();
			const held = ext.pending("send").find(rpc => rpc.params?.testCommand === "old-tail")!;
			bridge.extMessage(ext, helloWith([current], [2], "run-2"));
			await flush();
			const fresh = await attachPage(bridge, ext, c, cc, 2, "chrome/run-2");
			// Finish the new hello's independently authorized repairs while keeping the old tail held.
			for (const rpc of ext.pending("send").filter(rpc => rpc.id !== held.id)) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			const start = ext.rpcs("send").length;
			await answerCapturedRpc(bridge, ext, held, { ok: true, result: {} });
			const obsolete = ext.pending("send");
			for (const rpc of obsolete) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expect(ext.rpcs("send").slice(start)).toEqual([]);
			await expectPageUsable(bridge, ext, c, cc, fresh);
		}
	});
});

describe("RelayBridge complete-round continuations", () => {
	const autoAttachParams = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
	const childAttach: ExtToRelayMessage = {
		t: "cdpEvent",
		tabId: 1,
		method: "Target.attachedToTarget",
		params: { sessionId: "CHILD1", targetInfo: { targetId: "FRAME1", type: "iframe" } },
	};
	const nestedAttach: ExtToRelayMessage = {
		t: "cdpEvent",
		tabId: 1,
		sessionId: "CHILD1",
		method: "Target.attachedToTarget",
		params: { sessionId: "CHILD2", targetInfo: { targetId: "FRAME2", type: "iframe" } },
	};

	async function deliverFrame(bridge: RelayBridge, ext: FakeExtSocket, frame: ExtToRelayMessage): Promise<void> {
		bridge.extMessage(ext, JSON.stringify(frame));
		await flush();
	}

	async function openBridge(tabs: TabSnapshot[]) {
		const bridge = new RelayBridge({});
		const ext = new FakeExtSocket();
		await connectInstanceEach(bridge, ext, "chrome", tabs, [], "run-1");
		await flush();
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		return { bridge, ext, c, cc };
	}

	function expectSuccess(cdp: FakeCdpSocket, id: number, result: object = {}, sessionId?: string): void {
		expect(cdp.messages.filter(message => message.id === id)).toEqual([
			{ id, ...(sessionId === undefined ? {} : { sessionId }), result },
		]);
	}

	/** Acquire one page without batching attach answers or adding a trailing drain. */
	async function acquirePage(bridge: RelayBridge, ext: FakeExtSocket, cdp: FakeCdpSocket, conn: number) {
		const id = request(bridge, conn, "Target.attachToTarget", { targetId: targetId(1), flatten: true });
		await flush();
		const attaches = ext.pending("attach").filter(rpc => rpc.tabId === 1);
		if (attaches.length > 0) {
			expect(attaches).toHaveLength(1);
			await answerCapturedRpc(bridge, ext, attaches[0]!, { ok: true, result: {} });
		}
		const page = session(cdp, id);
		expectSuccess(cdp, id, { sessionId: page });
		return page;
	}

	function armSends(ext: FakeExtSocket, realSessionId?: string): Array<ExtRpc<"send">> {
		return ext
			.rpcs("send")
			.filter(rpc => rpc.tabId === 1 && rpc.method === "Target.setAutoAttach" && rpc.sessionId === realSessionId);
	}

	/** Only setup arms use this helper; overlapping commands retain their individual RPC ids. */
	async function armTarget(
		bridge: RelayBridge,
		ext: FakeExtSocket,
		cdp: FakeCdpSocket,
		conn: number,
		parent: string,
		realSessionId?: string,
	): Promise<void> {
		const before = new Set(armSends(ext, realSessionId).map(rpc => rpc.id));
		const id = request(bridge, conn, "Target.setAutoAttach", autoAttachParams, parent);
		await flush();
		const sends = armSends(ext, realSessionId).filter(rpc => !before.has(rpc.id));
		expect(sends).toHaveLength(1);
		await answerCapturedRpc(bridge, ext, sends[0]!, { ok: true, result: {} });
		expectSuccess(cdp, id, {}, parent);
	}

	function childLifecycle(cdp: FakeCdpSocket, child: string): Array<Record<string, unknown>> {
		return cdp.messages.filter(
			message =>
				(message.method === "Target.attachedToTarget" || message.method === "Target.detachedFromTarget") &&
				(message.params as { sessionId?: string } | undefined)?.sessionId === child,
		);
	}

	it.each([{ failure: "chrome-error" }, { failure: "timeout" }] as const)(
		"does not retry a close against a URL changed before its failure ($failure)",
		async ({ failure }) => {
			jest.useFakeTimers();
			try {
				const original = tab({ tabId: 2, url: "https://example.com/original" });
				const changed = { ...original, url: "https://example.com/changed" };
				const { bridge, ext, c, cc } = await openBridge([original]);
				const id = request(bridge, cc, "Target.closeTarget", { targetId: targetId(2) });
				await flush();
				const closes = ext.pending("removeTab");
				expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
				await deliverFrame(bridge, ext, { t: "tabUpdated", tab: changed });
				if (failure === "timeout") {
					jest.advanceTimersByTime(20_000);
					await flush();
				} else {
					await answerCapturedRpc(bridge, ext, closes[0]!, { ok: false, error: "dragging" });
				}
				expectCommandError(
					c,
					id,
					failure === "timeout" ? "extension rpc 'removeTab' timed out after 20000ms" : "dragging",
				);
				const start = ext.rpcs("removeTab").length;
				bridge.extMessage(ext, helloWith([changed]));
				await flush();
				expect(ext.rpcs("removeTab").slice(start)).toEqual([]);
				expectCommandError(c, id);
			} finally {
				jest.useRealTimers();
			}
		},
	);

	it.each([{ url: "matching" }, { url: "changed" }] as const)(
		"retries a late-created tab close only for its captured URL ($url)",
		async ({ url }) => {
			jest.useFakeTimers();
			try {
				const { bridge, ext, c, cc } = await openBridge([]);
				const original = tab({ tabId: 9, url: "https://example.com/late" });
				const id = request(bridge, cc, "Target.createTarget", { url: original.url });
				await flush();
				const creates = ext.pending("createTab");
				expect(creates).toHaveLength(1);
				jest.advanceTimersByTime(20_000);
				await flush();
				expectCommandError(c, id, "extension rpc 'createTab' timed out after 20000ms");
				await answerCapturedRpc(bridge, ext, creates[0]!, { ok: true, result: { tab: original } });
				expect(bridge.listTargets()).toEqual([]);
				const closes = ext.pending("removeTab");
				expect(closes.map(rpc => rpc.tabId)).toEqual([9]);
				await answerCapturedRpc(bridge, ext, closes[0]!, { ok: false, error: "dragging" });
				const start = ext.rpcs("removeTab").length;
				const current = url === "matching" ? original : { ...original, url: "https://example.com/changed" };
				bridge.extMessage(ext, helloWith([current]));
				await flush();
				expect(
					ext
						.rpcs("removeTab")
						.slice(start)
						.map(rpc => rpc.tabId),
				).toEqual(url === "matching" ? [9] : []);
				expectCommandError(c, id, "extension rpc 'createTab' timed out after 20000ms");
			} finally {
				jest.useRealTimers();
			}
		},
	);

	async function expectNavigatedRefusalIgnored(consumer: "explicit" | "helper" | "create", returned = false) {
		const original = tab({ tabId: 2, url: "https://example.com/original", title: "Original" });
		const changed = { ...original, url: "https://example.com/changed", title: "Changed" };
		const { bridge, ext, c, cc } = await openBridge(consumer === "explicit" ? [original] : []);
		const discover = request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		expectSuccess(c, discover);
		let id: number | undefined;
		if (consumer === "explicit") {
			id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
		} else {
			const auto = request(bridge, cc, "Target.setAutoAttach", autoAttachParams);
			await flush();
			expectSuccess(c, auto);
			if (consumer === "helper") {
				await deliverFrame(bridge, ext, { t: "tabCreated", tab: original });
			} else {
				id = request(bridge, cc, "Target.createTarget", { url: original.url });
				await flush();
				const creates = ext.pending("createTab");
				expect(creates).toHaveLength(1);
				await answerCapturedRpc(bridge, ext, creates[0]!, { ok: true, result: { tab: original } });
			}
		}
		const attaches = ext.pending("attach").filter(rpc => rpc.tabId === 2);
		expect(attaches).toHaveLength(1);
		const old = attaches[0]!;
		await deliverFrame(bridge, ext, { t: "tabUpdated", tab: changed });
		if (returned) await deliverFrame(bridge, ext, { t: "tabUpdated", tab: original });
		const current = returned ? original : changed;
		const start = c.messages.length;
		const cause = "Host access is restricted by policy.";
		await answerCapturedRpc(bridge, ext, old, { ok: false, error: cause });
		// Finish an erroneous cleanup by its own id so a held create reply cannot mask the violation.
		const obsoleteCloses = ext.pending("removeTab");
		const obsoleteDetaches = ext.pending("detach");
		for (const rpc of [...obsoleteCloses, ...obsoleteDetaches]) {
			await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		}
		if (id !== undefined) {
			expectCommandError(c, id);
			const error = c.messages.find(message => message.id === id)?.error as { message?: unknown } | undefined;
			expect(error?.message).toEqual(expect.stringContaining(cause));
		} else {
			expect(c.messages.slice(start).filter(message => typeof message.id === "number")).toEqual([]);
		}
		expect(obsoleteCloses).toEqual([]);
		expect(obsoleteDetaches).toEqual([]);
		expectNoRetirementSince(c, start);
		expect(bridge.listTargets()).toContainEqual(
			expect.objectContaining({ id: targetId(2), url: current.url, title: current.title }),
		);
		const fresh = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const freshAttaches = ext.pending("attach").filter(rpc => rpc.tabId === 2);
		expect(freshAttaches).toHaveLength(1);
		await answerCapturedRpc(bridge, ext, freshAttaches[0]!, { ok: true, result: {} });
		const page = session(c, fresh);
		expectSuccess(c, fresh, { sessionId: page });
		expect(targetNotices(c, targetId(2), "Target.attachedToTarget")).toEqual([
			expect.objectContaining({
				params: expect.objectContaining({
					sessionId: page,
					targetInfo: expect.objectContaining({ url: current.url, title: current.title }),
				}),
			}),
		]);
		if (id !== undefined) expectCommandError(c, id);
	}

	it.each([{ consumer: "explicit" }, { consumer: "helper" }, { consumer: "create" }] as const)(
		"does not apply an old attach refusal after navigation ($consumer)",
		async ({ consumer }) => {
			await expectNavigatedRefusalIgnored(consumer);
		},
	);

	it("does not restore an old refusal after navigating back to the same URL", async () => {
		await expectNavigatedRefusalIgnored("explicit", true);
	});

	it("keeps a pipelined page auto-attach arm after an earlier command fails", async () => {
		const { bridge, ext, c, cc } = await openBridge([tab({ tabId: 1 })]);
		const page = await acquirePage(bridge, ext, c, cc);
		const aCommand = request(bridge, cc, "Target.setAutoAttach", autoAttachParams, page);
		await flush();
		const aSends = armSends(ext);
		expect(aSends).toHaveLength(1);
		const a = aSends[0]!;
		const bCommand = request(bridge, cc, "Target.setAutoAttach", autoAttachParams, page);
		await flush();
		await answerCapturedRpc(bridge, ext, a, { ok: false, error: "Target.setAutoAttach failed" });
		// B can already be on the wire or become pending within A's one fixed drain.
		const b = armSends(ext).find(rpc => rpc.id !== a.id);
		expect(b).toBeDefined();
		await answerCapturedRpc(bridge, ext, b!, { ok: true, result: {} });
		expectCommandError(c, aCommand, "Target.setAutoAttach failed");
		expectSuccess(c, bCommand, {}, page);
		await deliverFrame(bridge, ext, childAttach);
		expect(childLifecycle(c, "CHILD1")).toEqual([
			{
				sessionId: page,
				method: "Target.attachedToTarget",
				params: { sessionId: "CHILD1", targetInfo: { targetId: "FRAME1", type: "iframe" } },
			},
		]);
	});

	it("rejects a queued page auto-attach command after its session is released", async () => {
		const { bridge, ext, c, cc } = await openBridge([tab({ tabId: 1 })]);
		const page = await acquirePage(bridge, ext, c, cc);
		const holder = await acquirePage(bridge, ext, c, cc);
		expect(holder).not.toBe(page);
		request(bridge, cc, "Target.setAutoAttach", autoAttachParams, page);
		await flush();
		const aSends = armSends(ext);
		expect(aSends).toHaveLength(1);
		const a = aSends[0]!;
		const bCommand = request(bridge, cc, "Target.setAutoAttach", autoAttachParams, page);
		await flush();
		const release = request(bridge, cc, "Target.detachFromTarget", { sessionId: page });
		await flush();
		expectSuccess(c, release);
		expect(c.messages.filter(message => message.method === "Target.detachedFromTarget")).toEqual([
			expect.objectContaining({ params: expect.objectContaining({ sessionId: page }) }),
		]);
		await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
		expectCommandError(c, bCommand);
		expect(armSends(ext)).toEqual([a]);
		expect(ext.rpcs("detach")).toEqual([]);
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(1) }));
	});

	it("does not overwrite a user group chosen while grouping is queued", async () => {
		const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
		const ext = new FakeExtSocket();
		const waiting = tab({ tabId: 2 });
		await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 1 }), waiting], [], "run-1");
		await flush();
		bridge.cdpConnected(new FakeCdpSocket(), targetId(1));
		await flush();
		const groups = ext.pending("group");
		expect(groups.map(rpc => rpc.tabIds)).toEqual([[1]]);
		bridge.cdpConnected(new FakeCdpSocket(), targetId(2));
		await flush();
		expect(ext.rpcs("group")).toEqual(groups);
		await deliverFrame(bridge, ext, { t: "tabUpdated", tab: { ...waiting, groupId: 77 } });
		await answerCapturedRpc(bridge, ext, groups[0]!, { ok: true, result: { grouped: { "1": 42 } } });
		expect(ext.rpcs("group").filter(rpc => rpc.tabIds.includes(2))).toEqual([]);
		expect(ext.rpcs("ungroup").filter(rpc => rpc.tabIds.includes(2))).toEqual([]);
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2), url: waiting.url }));
	});

	it("does not announce new children to a connection closed during child auto-attach", async () => {
		const { bridge, ext, c: d, cc: dc } = await openBridge([tab({ tabId: 1 })]);
		const dPage = await acquirePage(bridge, ext, d, dc);
		await armTarget(bridge, ext, d, dc, dPage);
		await deliverFrame(bridge, ext, childAttach);
		await armTarget(bridge, ext, d, dc, "CHILD1", "CHILD1");
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		const cPage = await acquirePage(bridge, ext, c, cc);
		await armTarget(bridge, ext, c, cc, cPage);
		expect(childLifecycle(c, "CHILD1")).toHaveLength(1);
		const before = new Set(armSends(ext, "CHILD1").map(rpc => rpc.id));
		request(bridge, cc, "Target.setAutoAttach", autoAttachParams, "CHILD1");
		await flush();
		const sends = armSends(ext, "CHILD1").filter(rpc => !before.has(rpc.id));
		expect(sends).toHaveLength(1);
		bridge.cdpClosed(cc);
		await flush();
		await deliverFrame(bridge, ext, nestedAttach);
		await answerCapturedRpc(bridge, ext, sends[0]!, { ok: true, result: {} });
		expect(childLifecycle(c, "CHILD2")).toEqual([]);
		expect(childLifecycle(d, "CHILD2")).toEqual([
			{
				sessionId: "CHILD1",
				method: "Target.attachedToTarget",
				params: { sessionId: "CHILD2", targetInfo: { targetId: "FRAME2", type: "iframe" } },
			},
		]);
		expect(ext.rpcs("detach")).toEqual([]);
	});

	it("does not replay nested children after their parent ends during child auto-attach", async () => {
		const { bridge, ext, c: d, cc: dc } = await openBridge([tab({ tabId: 1 })]);
		const dPage = await acquirePage(bridge, ext, d, dc);
		await armTarget(bridge, ext, d, dc, dPage);
		await deliverFrame(bridge, ext, childAttach);
		await armTarget(bridge, ext, d, dc, "CHILD1", "CHILD1");
		await deliverFrame(bridge, ext, nestedAttach);
		expect(childLifecycle(d, "CHILD2")).toHaveLength(1);
		// C learns CHILD1 only after CHILD2's live event, so only the held replay can announce CHILD2.
		const c = new FakeCdpSocket();
		const cc = bridge.cdpConnected(c);
		await flush();
		const cPage = await acquirePage(bridge, ext, c, cc);
		await armTarget(bridge, ext, c, cc, cPage);
		expect(childLifecycle(c, "CHILD1")).toEqual([
			expect.objectContaining({ sessionId: cPage, method: "Target.attachedToTarget" }),
		]);
		expect(childLifecycle(c, "CHILD2")).toEqual([]);
		const before = new Set(armSends(ext, "CHILD1").map(rpc => rpc.id));
		const id = request(bridge, cc, "Target.setAutoAttach", autoAttachParams, "CHILD1");
		await flush();
		const sends = armSends(ext, "CHILD1").filter(rpc => !before.has(rpc.id));
		expect(sends).toHaveLength(1);
		await deliverFrame(bridge, ext, {
			t: "cdpEvent",
			tabId: 1,
			method: "Target.detachedFromTarget",
			params: { sessionId: "CHILD1" },
		});
		expect(childLifecycle(c, "CHILD1")).toEqual([
			expect.objectContaining({ sessionId: cPage, method: "Target.attachedToTarget" }),
			{ sessionId: cPage, method: "Target.detachedFromTarget", params: { sessionId: "CHILD1" } },
		]);
		await answerCapturedRpc(bridge, ext, sends[0]!, { ok: true, result: {} });
		expect(childLifecycle(c, "CHILD2")).toEqual([]);
		expectSuccess(c, id, {}, "CHILD1");
		expect(ext.rpcs("detach")).toEqual([]);
		expect(ext.rpcs("removeTab")).toEqual([]);
		expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(1) }));
	});

	/** One real macrotask, so a rejection left unhandled reaches the cell's listener while it is still installed. */
	async function nextMacrotask(): Promise<void> {
		const macrotask = Promise.withResolvers<void>();
		setImmediate(macrotask.resolve);
		await macrotask.promise;
	}

	/** The message of the error reply to `id`; {@link expectCommandError} first checks that it is the only reply. */
	function errorMessage(cdp: FakeCdpSocket, id: number): string {
		const error = cdp.messages.find(message => message.id === id)?.error as { message?: unknown } | undefined;
		if (typeof error?.message !== "string") throw new Error(`command ${id} got no error message`);
		return error.message;
	}

	/** A {@link FakeExtSocket} whose `send` of an attach RPC frame throws while armed, as a failing native socket's does. */
	class AttachThrowingExtSocket extends FakeExtSocket {
		armed = false;
		/** The attach frames whose send threw. */
		readonly thrown: Array<ExtRpc<"attach">> = [];
		override send(text: string): void {
			const frame = JSON.parse(text) as RelayToExtMessage;
			if (this.armed && frame.t === "rpc" && frame.op === "attach") {
				this.thrown.push(frame as ExtRpc<"attach">);
				throw new Error("native socket send failed");
			}
			super.send(text);
		}
	}

	/** bridge.ts `RPC_TIMEOUT_MS`: the deadline `#rpc` registers for each request of the cells below. */
	const RPC_TIMEOUT_MS = 20_000;
	/**
	 * SA1's timer spy, for the cells below: between `arm()` and `settled()` each timer created is recorded with its delay,
	 * and every handle passed to `clearTimeout` is recorded. `settled()` returns how many RPC deadlines (delay
	 * {@link RPC_TIMEOUT_MS}) the window created and how many of them had not reached `clearTimeout` by then. `restore`
	 * puts the spied functions back once; call it before `jest.useRealTimers()`.
	 */
	function spyOnAttachTimers() {
		const spiedSetTimeout = globalThis.setTimeout;
		const spiedClearTimeout = globalThis.clearTimeout;
		const cleared = new Set<unknown>();
		let created: Array<{ handle: unknown; delay: unknown }> | undefined;
		let restored = false;
		globalThis.setTimeout = ((handler: () => void, delay?: number, ...args: unknown[]) => {
			const handle = spiedSetTimeout(handler, delay, ...args);
			created?.push({ handle, delay });
			return handle;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
			cleared.add(handle);
			spiedClearTimeout(handle);
		}) as typeof clearTimeout;
		return {
			arm(): void {
				created = [];
			},
			settled(): { rpcTimers: number; uncleared: number } {
				if (!created) throw new Error("settled() without arm()");
				const rpc = created.filter(timer => timer.delay === RPC_TIMEOUT_MS);
				created = undefined;
				return { rpcTimers: rpc.length, uncleared: rpc.filter(timer => !cleared.has(timer.handle)).length };
			},
			restore(): void {
				if (restored) return;
				restored = true;
				globalThis.setTimeout = spiedSetTimeout;
				globalThis.clearTimeout = spiedClearTimeout;
			},
		};
	}

	const throwingSendConsumers: Array<{ consumer: "explicit" | "initial" | "hello" | "helper" | "create" }> = (
		["explicit", "initial", "hello", "helper", "create"] as const
	).map(consumer => ({ consumer }));
	// AF1, plan v15. Source prediction, not a run result. At C every cell first fails at a false-refusal assertion: C's
	// #rpc cleans up the throwing send and rejects with its raw error (C bridge.ts:3434-3441), and the attach rejection
	// handler stores that error as Chrome's refusal (C bridge.ts:3176-3186, written at :3184-3185), which hides the
	// target (:3294-3299). Explicit and initial then fail at zero Target.targetDestroyed (:1887-1888, :1840-1843), hello
	// at its retained held session (reattach_failed, :2457-2460), helper at zero Target.targetDestroyed (:2431-2435),
	// create at not "Chrome refused to attach" (:2147-2150). At S, no credit and no blame: the throw leaves the non-async
	// #rpc (S bridge.ts:2390-2403) before #attach chains its handlers (S bridge.ts:2241-2253), so no refusal is written
	// (S bridge.ts:2257) and the RPC's timer and pending entry leak. Explicit first fails at the uncleared deadline;
	// initial at its reply (S bridge.ts:1066-1068 answers the raw error); hello at the armed throw, which never fires
	// (extClosed cleared attached at S bridge.ts:631, and S bridge.ts:867 reattaches only a tab seen attached). Helper
	// and create leave S bridge.ts:1903's rejection unhandled; their own first assertion failures are the uncleared
	// deadline and the owned-tab close (the raw error leaves the handler at S bridge.ts:1600, before S bridge.ts:1602).
	describe("AF1 throwing attach send", () => {
		// bun ends a cell that fails on an unhandled rejection while its body still runs: the next case waits for that
		// body, so its finally restores the clock, the timer spy and the listener before any later case starts.
		let af1Body: Promise<void> | undefined;
		// Set once bun has ended the running cell and started its afterEach.
		let af1Ended = false;
		afterEach(async () => {
			af1Ended = true;
			if (af1Body) await Promise.allSettled([af1Body]);
			af1Body = undefined;
		});
		it.each(throwingSendConsumers)(
			"does not treat a throwing attach send as a Chrome refusal ($consumer)",
			async ({ consumer }) => {
				af1Ended = false;
				af1Body = (async () => {
					// SA1's leak containment: a fake clock, its timer spy and an unhandled-rejection collector, all
					// restored below.
					jest.useFakeTimers();
					const timers = spyOnAttachTimers();
					const unhandled: unknown[] = [];
					const onUnhandled = (reason: unknown) => {
						unhandled.push(reason);
					};
					process.on("unhandledRejection", onUnhandled);
					try {
						const sendError = "native socket send failed";
						const current = tab({ tabId: 2, url: "https://example.com/current" });
						const other = tab({ tabId: 1, url: "https://example.com/other" });
						const bridge = new RelayBridge({});
						const ext = new AttachThrowingExtSocket();
						const listed = consumer === "helper" ? [] : consumer === "create" ? [other] : [current];
						await connectInstanceEach(bridge, ext, "chrome", listed, [], "run-1");
						await flush();
						const c = new FakeCdpSocket();
						const cc = bridge.cdpConnected(c);
						await flush();
						const discover = request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
						await flush();
						expectSuccess(c, discover);
						// The socket whose attach frame throws: for the hello cell, the replacement's.
						let sender = ext;
						let deadlines: { rpcTimers: number; uncleared: number };
						if (consumer === "explicit") {
							timers.arm();
							ext.armed = true;
							const id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
							await flush();
							deadlines = timers.settled();
							// One error, carrying the transport error exactly once.
							expectCommandError(c, id);
							expect(errorMessage(c, id).split(sendError)).toHaveLength(2);
							expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toEqual([]);
							expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
							// No socket closure, and no attach retried.
							expect(ext.closed).toBeFalse();
							expect(ext.thrown).toHaveLength(1);
						} else if (consumer === "initial") {
							const start = c.messages.length;
							timers.arm();
							ext.armed = true;
							const auto = request(bridge, cc, "Target.setAutoAttach", autoAttachParams);
							await flush();
							deadlines = timers.settled();
							expectSuccess(c, auto);
							expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toEqual([]);
							expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
							// No spurious session.
							expect(
								c.messages.slice(start).filter(message => message.method === "Target.attachedToTarget"),
							).toEqual([]);
						} else if (consumer === "hello") {
							const held = await attachPage(bridge, ext, c, cc, 2, "chrome/run-1");
							bridge.extClosed(ext);
							await flush();
							sender = new AttachThrowingExtSocket();
							sender.armed = true;
							const start = c.messages.length;
							timers.arm();
							await connectInstanceEach(bridge, sender, "chrome", [current], [], "run-1");
							await flush();
							deadlines = timers.settled();
							const since = c.messages.slice(start);
							// The held session is retained: nothing detaches it, and no reattach_failed notice reaches it.
							expect(
								since.filter(
									message =>
										message.method === "Target.detachedFromTarget" &&
										(message.params as { sessionId?: unknown } | undefined)?.sessionId === held,
								),
							).toEqual([]);
							expect(since.filter(message => message.method === "OMP.debuggerDetached")).toEqual([]);
							expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toEqual([]);
							expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
						} else if (consumer === "helper") {
							const auto = request(bridge, cc, "Target.setAutoAttach", autoAttachParams);
							await flush();
							expectSuccess(c, auto);
							const start = c.messages.length;
							timers.arm();
							ext.armed = true;
							await deliverFrame(bridge, ext, { t: "tabCreated", tab: current });
							deadlines = timers.settled();
							// Discovery's creation is retained.
							expect(targetNotices(c, targetId(2), "Target.targetCreated")).toHaveLength(1);
							expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toEqual([]);
							expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
							// No command was sent, so no reply is fabricated.
							expect(c.messages.slice(start).filter(message => typeof message.id === "number")).toEqual([]);
						} else {
							const auto = request(bridge, cc, "Target.setAutoAttach", autoAttachParams);
							await flush();
							const offered = ext.pending("attach");
							expect(offered.map(rpc => rpc.tabId)).toEqual([1]);
							await answerCapturedRpc(bridge, ext, offered[0]!, { ok: true, result: {} });
							expectSuccess(c, auto);
							const id = request(bridge, cc, "Target.createTarget", { url: current.url });
							await flush();
							const creates = ext.pending("createTab");
							expect(creates).toHaveLength(1);
							const start = c.messages.length;
							timers.arm();
							ext.armed = true;
							await answerCapturedRpc(bridge, ext, creates[0]!, { ok: true, result: { tab: current } });
							// The create settles behind its attach and cleanup chain: drain once more.
							await flush();
							// The owned-tab cleanup's close, answered by its captured id.
							const closes = ext.pending("removeTab");
							for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
							deadlines = timers.settled();
							// One error with the transport cause, and no targetId.
							expectCommandError(c, id);
							expect(errorMessage(c, id)).toContain(sendError);
							expect(errorMessage(c, id)).not.toContain("Chrome refused to attach");
							expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
							// No false refusal retirement of the other tab.
							expect(targetNotices(c, targetId(1), "Target.targetDestroyed")).toEqual([]);
							expect(
								c.messages.slice(start).filter(message => message.method === "Target.detachedFromTarget"),
							).toEqual([]);
							expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(1) }));
						}
						// The armed throw fired on exactly one attach frame, and every RPC deadline of its window was
						// cleared.
						expect(sender.thrown).toHaveLength(1);
						expect(deadlines.rpcTimers).toBeGreaterThan(0);
						expect(deadlines.uncleared).toBe(0);
						if (consumer === "explicit" || consumer === "initial" || consumer === "helper") {
							// Disarmed, a fresh explicit attach reaches the extension and succeeds.
							sender.armed = false;
							const fresh = request(bridge, cc, "Target.attachToTarget", {
								targetId: targetId(2),
								flatten: true,
							});
							await flush();
							const attaches = sender.pending("attach").filter(rpc => rpc.tabId === 2);
							expect(attaches).toHaveLength(1);
							await answerCapturedRpc(bridge, sender, attaches[0]!, { ok: true, result: {} });
							const page = session(c, fresh);
							expectSuccess(c, fresh, { sessionId: page });
							if (consumer === "explicit") await expectPageUsable(bridge, sender, c, cc, page);
						}
						// As SA1: run out every RPC deadline still on the fake clock, then give a rejection left
						// unhandled one real macrotask to reach the collector.
						jest.advanceTimersByTime(25_000);
						await flush();
						timers.restore();
						jest.useRealTimers();
						await nextMacrotask();
						expect(unhandled).toEqual([]);
					} finally {
						timers.restore();
						jest.useRealTimers();
						// After a failed assertion too: a rejection left unhandled surfaces in this cell, never in a
						// later case.
						await nextMacrotask();
						process.off("unhandledRejection", onUnhandled);
					}
				})();
				try {
					await af1Body;
				} catch (error) {
					// A cell bun already ended has failed on that rejection; its body's later error would only print
					// between tests.
					if (!af1Ended) throw error;
				}
			},
		);
	});

	/**
	 * AF2's schedule, each frame drained: explicit attach A at U0, held; a Chrome detach for `reason`; navigation of the
	 * same object to U1; explicit attach B, refused with "B-error: policy refusal"; then A's held RPC answers success.
	 */
	async function attachAcrossDetachAndRefusal(reason: "replaced_with_devtools" | "canceled_by_user") {
		const u0 = tab({ tabId: 2, url: "https://example.com/u0" });
		const { bridge, ext, c, cc } = await openBridge([u0]);
		const discover = request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
		await flush();
		expectSuccess(c, discover);
		const a = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const aSends = ext.pending("attach");
		expect(aSends.map(rpc => rpc.tabId)).toEqual([2]);
		await deliverFrame(bridge, ext, { t: "detached", tabId: 2, reason });
		await deliverFrame(bridge, ext, { t: "tabUpdated", tab: { ...u0, url: "https://example.com/u1" } });
		const b = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
		await flush();
		const bSends = ext.pending("attach").filter(rpc => rpc.id !== aSends[0]!.id);
		expect(bSends.map(rpc => rpc.tabId)).toEqual([2]);
		await answerCapturedRpc(bridge, ext, bSends[0]!, { ok: false, error: "B-error: policy refusal" });
		expect(c.messages.filter(message => message.id === a)).toEqual([]);
		const start = c.messages.length;
		await answerCapturedRpc(bridge, ext, aSends[0]!, { ok: true, result: {} });
		return { bridge, ext, c, a, b, start };
	}

	// AF2, plan v15. Source prediction, not a run result: fails at S and at C at A's not "B-error" assertion. A's success
	// answer comes after a Chrome detach invalidated it, and that branch returns the tab's current refusal, which B wrote
	// after the navigation: S bridge.ts:2245-2246, C bridge.ts:3153-3159.
	it("does not borrow a newer attach refusal for an older detached attempt", async () => {
		const { bridge, ext, c, a, b, start } = await attachAcrossDetachAndRefusal("replaced_with_devtools");
		// Finish an erroneous cleanup by its own id, so a pending one cannot hide behind the assertions below.
		const closes = ext.pending("removeTab");
		const detaches = ext.pending("detach");
		for (const rpc of [...closes, ...detaches]) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
		expectCommandError(c, b);
		expect(errorMessage(c, b)).toContain("B-error: policy refusal");
		expectCommandError(c, a);
		// A's settlement retires, detaches and closes nothing more.
		expectNoRetirementSince(c, start);
		expect(closes).toEqual([]);
		expect(detaches).toEqual([]);
		// The cause: A's own detach, never B's later refusal.
		expect(errorMessage(c, a)).not.toContain("B-error");
		expect(errorMessage(c, a)).toContain("Chrome detached the tab during the attach");
	});

	// AF2-cancel, plan v15. Source prediction, not a run result: fails at S and at C at A's not "B-error" assertion, at
	// the same read (S bridge.ts:2245-2246, C bridge.ts:3153-3159): the navigation clears the user cancel's refusal, and
	// B's refusal replaces it before A's answer.
	it("preserves user-cancel cause on a detached attach attempt without borrowing a later refusal", async () => {
		const { c, a, b } = await attachAcrossDetachAndRefusal("canceled_by_user");
		expectCommandError(c, b);
		expect(errorMessage(c, b)).toContain("B-error");
		expectCommandError(c, a);
		expect(errorMessage(c, a)).not.toContain("B-error");
		expect(errorMessage(c, a)).toContain("the user cancelled Chrome's debugging bar");
	});

	describe("RelayBridge whole-member correction round", () => {
		const U = "https://example.com/created";

		/**
		 * M-F1's schedule up to the held create answer: C, which never sent `Target.setAutoAttach`, creates U, and Chrome
		 * reports tab 2 before its `createTab` answer. `answerCreate` answers that RPC with tab 2, then answers each close
		 * it sent, by captured id.
		 */
		async function createWithoutAutoAttach() {
			const { bridge, ext, c, cc } = await openBridge([]);
			const id = request(bridge, cc, "Target.createTarget", { url: U });
			await flush();
			const creates = ext.pending("createTab");
			expect(creates).toHaveLength(1);
			const created = tab({ tabId: 2, url: U });
			await deliverFrame(bridge, ext, { t: "tabCreated", tab: created });
			const answerCreate = async (): Promise<void> => {
				await answerCapturedRpc(bridge, ext, creates[0]!, { ok: true, result: { tab: created } });
				const closes = ext.pending("removeTab");
				for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			};
			return { bridge, ext, c, id, created, answerCreate };
		}

		// M-F1: without automatic attach, the create answered with the id of a target that became unavailable before
		// Chrome's answer, so the client drives a page the relay hides, and nothing closes the tab it opened.
		it.each([{ cause: "restricted" }, { cause: "protocol" }, { cause: "discard" }, { cause: "refused" }] as const)(
			"errors once when a created target is unavailable at its create answer without auto-attach ($cause)",
			async ({ cause }) => {
				const { bridge, ext, c, id, created, answerCreate } = await createWithoutAutoAttach();
				// The refused cell's own attach, from a second client; the other cells send none.
				let own: Array<ExtRpc<"attach">> = [];
				if (cause === "restricted") {
					await deliverFrame(bridge, ext, { t: "tabUpdated", tab: { ...created, url: "chrome://settings/" } });
				} else if (cause === "protocol") {
					bridge.extMessage(ext, helloFrame([created], [], "run-1", { discardedTabsProtocol: 0 }));
					await flush();
				} else if (cause === "discard") {
					await deliverFrame(bridge, ext, { t: "tabUpdated", tab: { ...created, discarded: true } });
				} else {
					const d = new FakeCdpSocket();
					const dc = bridge.cdpConnected(d);
					await flush();
					request(bridge, dc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
					await flush();
					own = ext.pending("attach");
					expect(own.map(rpc => rpc.tabId)).toEqual([2]);
					await answerCapturedRpc(bridge, ext, own[0]!, { ok: false, error: "Cannot attach to this target." });
				}
				await answerCreate();
				expectCommandError(c, id);
				expect(c.messages.filter(message => message.method === "Target.attachedToTarget")).toEqual([]);
				expect(ext.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([2]);
				expect(ext.rpcs("attach")).toEqual(own);
			},
		);

		// M-F1-live, guard: the M-F1 error must not reach a created target that stays live without automatic attach,
		// whether Chrome's object for it changed page or a newer object replaced it.
		it.each([{ case: "newer-live" }, { case: "replacement" }] as const)(
			"keeps a created target's id without auto-attach while it stays live ($case)",
			async ({ case: shape }) => {
				const { bridge, ext, c, id, created, answerCreate } = await createWithoutAutoAttach();
				const newer = { ...created, url: "https://example.com/newer", title: "Newer" };
				if (shape === "replacement") {
					bridge.extMessage(ext, helloWith([]));
					await flush();
				}
				await deliverFrame(bridge, ext, { t: "tabUpdated", tab: newer });
				await answerCreate();
				expectSuccess(c, id, { targetId: targetId(2) });
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({ id: targetId(2), url: newer.url, title: newer.title }),
				);
				expect(ext.rpcs("removeTab")).toEqual([]);
				expect(ext.rpcs("attach")).toEqual([]);
			},
		);

		/**
		 * M-N1's schedule up to the attach answer: C turns on automatic attach and creates U, and the `createTab` answer
		 * with tab 2 starts the helper attach A, which the create joins. A is returned unanswered.
		 */
		async function createDuringAttach() {
			const { bridge, ext, c, cc } = await openBridge([]);
			request(bridge, cc, "Target.setAutoAttach", autoAttachParams);
			await flush();
			const id = request(bridge, cc, "Target.createTarget", { url: U });
			await flush();
			const creates = ext.pending("createTab");
			expect(creates).toHaveLength(1);
			await answerCapturedRpc(bridge, ext, creates[0]!, { ok: true, result: { tab: tab({ tabId: 2, url: U }) } });
			const attaches = ext.pending("attach");
			expect(attaches.map(rpc => rpc.tabId)).toEqual([2]);
			return { bridge, ext, c, cc, id, a: attaches[0]! };
		}

		// M-N1: the create's client left during the attach, so nobody learns the new tab's id. The relay must close the
		// tab instead of answering the closed connection and leaving the tab open in the user's browser.
		it("closes the unreturned tab of a create whose client left during its attachment", async () => {
			const { bridge, ext, c, cc, a } = await createDuringAttach();
			bridge.cdpClosed(cc);
			await flush();
			const departedAt = c.messages.length;
			await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
			// The close comes first: without the fix, the create also answers the departed connection with a success.
			const closes = ext.pending("removeTab");
			expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
			expect(c.messages.slice(departedAt)).toEqual([]);
			const detaches = ext.pending("detach");
			for (const rpc of [...closes, ...detaches])
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			await deliverFrame(bridge, ext, { t: "tabRemoved", tabId: 2 });
			expect(ext.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([2]);
			expect(bridge.listTargets()).toEqual([]);
		});

		// M-N1-guard: the M-N1 close must not reach a created tab whose client stays to learn its id, a live
		// replacement at the same URL that owns the key, or a tab whose browser run changed during the attach.
		it.each([{ case: "connected" }, { case: "replacement" }, { case: "run-changed" }] as const)(
			"leaves a created tab alone unless its client left owning it ($case)",
			async ({ case: shape }) => {
				const { bridge, ext, c, cc, id, a } = await createDuringAttach();
				const replacement = tab({ tabId: 2, url: U, title: "Replacement" });
				// A client that sees the surviving target, and its message count before A's answer.
				let watcher: FakeCdpSocket | undefined;
				let start = 0;
				if (shape === "replacement") {
					bridge.extMessage(ext, helloWith([]));
					await flush();
					await deliverFrame(bridge, ext, { t: "tabUpdated", tab: replacement });
					const own = ext.pending("attach").filter(rpc => rpc.id !== a.id);
					expect(own.map(rpc => rpc.tabId)).toEqual([2]);
					await answerCapturedRpc(bridge, ext, own[0]!, { ok: true, result: {} });
					watcher = new FakeCdpSocket();
					const wc = bridge.cdpConnected(watcher);
					await flush();
					request(bridge, wc, "Target.setDiscoverTargets", { discover: true });
					await flush();
					start = watcher.messages.length;
				}
				if (shape !== "connected") {
					bridge.cdpClosed(cc);
					await flush();
				}
				if (shape === "run-changed") {
					bridge.extMessage(ext, helloWith([tab({ tabId: 2, url: "https://example.com/new-run" })], [2], "run-2"));
					await flush();
					await answerSwitches(bridge, ext);
					watcher = new FakeCdpSocket();
					const wc = bridge.cdpConnected(watcher);
					await flush();
					const pageCommand = request(bridge, wc, "Target.attachToTarget", {
						targetId: targetId(2, "page", "run-2"),
						flatten: true,
					});
					await flush();
					session(watcher, pageCommand);
					start = watcher.messages.length;
				}
				await answerCapturedRpc(bridge, ext, a, { ok: true, result: {} });
				const closes = ext.pending("removeTab");
				for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
				if (shape === "connected") expectSuccess(c, id, { targetId: targetId(2) });
				expect(closes).toEqual([]);
				if (shape === "replacement") {
					expect(bridge.listTargets()).toContainEqual(
						expect.objectContaining({ id: targetId(2), url: U, title: replacement.title }),
					);
				}
				if (watcher) expectNoRetirementSince(watcher, start);
			},
		);

		/**
		 * M-F2-create's start: a browser with no tabs, C discovering and auto-attaching, and C's create of U. Its
		 * `createTab` RPC is returned unanswered, with tab 2 at U, the tab Chrome creates for it.
		 */
		async function createWithAutoAttach(identity: PeerIdentity) {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const run = identity === "named" ? "run-1" : "";
			await connectInstanceEach(bridge, ext, "chrome", [], [], run);
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			request(bridge, cc, "Target.setAutoAttach", autoAttachParams);
			await flush();
			const id = request(bridge, cc, "Target.createTarget", { url: U });
			await flush();
			const creates = ext.pending("createTab");
			expect(creates).toHaveLength(1);
			return { bridge, ext, run, c, cc, id, create: creates[0]!, created: tab({ tabId: 2, url: U }) };
		}

		// M-F2-create: the create's attach lost its socket after its created object retired, and another object B
		// holds tab 2 when the create decides. Its cleanup must not close B, which another client drives, through the
		// replacement drain or the next hello's drain. Only an object the replacing hello made at U, which nobody
		// holds, or the omitted tab that hello restores, is the unreturned tab to close.
		const createLossCases = (["named", "sessionless"] as const).flatMap(identity =>
			(
				[
					["close-first", "live"],
					["replacement-empty", "live"],
					["replacement-attached", "live"],
					["replacement-empty", "earlier-hello"],
					["replacement-empty", "replacing-hello"],
					["replacement-empty", "other-then-back"],
					["close-first", "omitted"],
				] as const
			).map(([disconnect, restore]) => ({ identity, disconnect, restore })),
		);
		it.each(createLossCases)(
			"leaves a live replacement alone when create attachment loses its socket ($identity, $disconnect, $restore)",
			async ({ identity, disconnect, restore }) => {
				const { bridge, ext, run, c, id, create, created } = await createWithAutoAttach(identity);
				await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: created } });
				const attaches = ext.pending("attach");
				expect(attaches.map(rpc => rpc.tabId)).toEqual([2]);
				const a = attaches[0]!;
				// The omission retires the created object while its attach `a` is out.
				bridge.extMessage(ext, helloWith([], [], run));
				await flush();
				// B, tab 2's object when the create decides: at U, or at another page for `other-then-back`.
				const replacement =
					restore === "other-then-back" ? { ...created, url: "https://example.com/other" } : created;
				// D drives B's page from before the loss: a live report's object, an earlier hello's, or another page's.
				let holder: { d: FakeCdpSocket; dc: number; page: string; start: number } | undefined;
				if (restore === "live" || restore === "earlier-hello" || restore === "other-then-back") {
					if (restore === "earlier-hello") bridge.extMessage(ext, helloWith([replacement], [], run));
					else bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
					await flush();
					const b = ext.pending("attach").find(rpc => rpc.id !== a.id);
					expect(b?.tabId).toBe(2);
					const d = new FakeCdpSocket();
					const dc = bridge.cdpConnected(d);
					await flush();
					const pageCommand = request(bridge, dc, "Target.attachToTarget", {
						targetId: targetId(2, "page", run),
						flatten: true,
					});
					await flush();
					await answerCapturedRpc(bridge, ext, b!, { ok: true, result: {} });
					const page = session(d, pageCommand);
					expect(ext.pending("attach")).toEqual([a]);
					holder = { d, dc, page, start: d.messages.length };
				}
				if (disconnect === "close-first") {
					bridge.extClosed(ext);
					await flush();
					// No socket replaced the lost one, so the create answers now, with the original loss cause.
					if (restore === "live") {
						expectCommandError(c, id);
						expect(errorMessage(c, id)).toContain("relay extension socket lost: it closed");
					}
				}
				// `back` lists B, or for `replacing-hello` and `omitted` tab 2 at U, which its hello creates.
				const back = new FakeExtSocket();
				const attached = disconnect === "replacement-empty" || restore === "omitted" ? [] : [2];
				await connectInstanceEach(bridge, back, "chrome", [replacement], attached, run);
				await flush();
				if (restore === "other-then-back") {
					// B returns to U on `back`, and `back`'s next hello lists it attached at U.
					await deliverFrame(bridge, back, { t: "tabUpdated", tab: created });
					bridge.extMessage(back, helloWith([created], [2], run));
					await flush();
				}
				const cause = disconnect === "close-first" ? "it closed" : "a new socket replaced it";
				if (restore === "replacing-hello" || restore === "omitted") {
					// Guard: no session holder or other client's claim stands for this object at U, so it is closed.
					const closes = back.pending("removeTab");
					expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
					if (restore === "replacing-hello") expect(c.messages.filter(message => message.id === id)).toEqual([]);
					await answerCapturedRpc(bridge, back, closes[0]!, { ok: true, result: {} });
					await deliverFrame(bridge, back, { t: "detached", tabId: 2, reason: "target_closed" });
					await deliverFrame(bridge, back, { t: "tabRemoved", tabId: 2 });
					expectCommandError(c, id);
					expect(errorMessage(c, id)).toContain(`relay extension socket lost: ${cause}`);
					expect(bridge.listTargets()).toEqual([]);
					return;
				}
				const erroneous = back.pending("removeTab");
				for (const rpc of erroneous) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				expect(erroneous).toEqual([]);
				expectCommandError(c, id);
				expect(errorMessage(c, id)).toContain(`relay extension socket lost: ${cause}`);
				const { d, dc, page, start } = holder!;
				expectNoRetirementSince(d, start);
				expect(back.rpcs("detach")).toEqual([]);
				for (const rpc of back.pending("attach"))
					await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				await expectPageUsable(bridge, back, d, dc, page);
			},
		);

		// M-F2-create, the replacing hello's own object B at U: the create's attach waits on A's release, whose turn
		// comes behind B's switch repairs on `back`, so only the held repair replies keep the create from deciding while
		// D acts. C's automatic session on B is released before the decision, so C's own session cannot veto the
		// close: D's held page, D's claim, or B's other page must keep B open.
		const createBehindReleaseCases = (["named", "sessionless"] as const).flatMap(identity =>
			(["replacing-hello-held", "replacing-hello-claimed", "replacing-hello-changed-url"] as const).map(restore => ({
				identity,
				disconnect: "replacement-attached" as const,
				restore,
			})),
		);
		it.each(createBehindReleaseCases)(
			"leaves a live replacement alone when create attachment loses its socket ($identity, $disconnect, $restore)",
			async ({ identity, restore }) => {
				const { bridge, ext, run, c, cc, id, create, created } = await createWithAutoAttach(identity);
				// Chrome reports A before its create answer, and C's automatic attach to A settles.
				await deliverFrame(bridge, ext, { t: "tabCreated", tab: created });
				const offered = ext.pending("attach");
				expect(offered.map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, ext, offered[0]!, { ok: true, result: {} });
				// C takes A's page and enables FOCUS on it.
				const pageCommand = request(bridge, cc, "Target.attachToTarget", {
					targetId: targetId(2, "page", run),
					flatten: true,
				});
				await flush();
				const page = session(c, pageCommand);
				request(bridge, cc, FOCUS, { enabled: true }, page);
				await flush();
				const enable = ext.pending("send");
				expect(enable).toMatchObject([{ tabId: 2, method: FOCUS, params: { enabled: true } }]);
				await answerCapturedRpc(bridge, ext, enable[0]!, { ok: true, result: {} });
				// C releases both its sessions on A: A's release waits behind the FOCUS reset, whose reply stays held.
				request(bridge, cc, "Target.detachFromTarget", { sessionId: page });
				await flush();
				request(bridge, cc, "Target.detachFromTarget", { sessionId: automaticSession(c, 2, run) });
				await flush();
				expect(ext.pending("send")).toMatchObject([{ tabId: 2, method: FOCUS, params: { enabled: false } }]);
				expect(ext.rpcs("detach")).toEqual([]);
				// The create's attach waits on A's release; the omission then retires A.
				await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: created } });
				expect(ext.pending("attach")).toEqual([]);
				bridge.extMessage(ext, helloWith([], [], run));
				await flush();
				// The replacing hello creates B attached, offers it to C, and queues B's switch repairs behind the old
				// tails; their replies stay held.
				const replacement =
					restore === "replacing-hello-changed-url" ? { ...created, url: "https://example.com/other" } : created;
				const back = new FakeExtSocket();
				await connectInstanceEach(bridge, back, "chrome", [replacement], [2], run);
				await flush();
				expect(back.pending("send").filter(rpc => rpc.method === FOCUS || rpc.method === CHOOSER)).toHaveLength(2);
				expect(targetNotices(c, targetId(2, "tab", run), "Target.attachedToTarget")).toHaveLength(2);
				// D's stake in B: a page held through the attached shortcut, or a connect-time claim.
				const d = new FakeCdpSocket();
				let dc = -1;
				let held = "";
				let start = 0;
				if (restore === "replacing-hello-held") {
					dc = bridge.cdpConnected(d);
					await flush();
					const attachCommand = request(bridge, dc, "Target.attachToTarget", {
						targetId: targetId(2, "page", run),
						flatten: true,
					});
					await flush();
					held = session(d, attachCommand);
					await expectPageUsable(bridge, back, d, dc, held);
					start = d.messages.length;
				} else if (restore === "replacing-hello-claimed") {
					dc = bridge.cdpConnected(d, targetId(2, "page", run));
					await flush();
				}
				// C's automatic session on B would veto the close by itself: release it.
				request(bridge, cc, "Target.detachFromTarget", { sessionId: automaticSession(c, 2, run) });
				await flush();
				expect(c.messages.filter(message => message.id === id)).toEqual([]);
				// Release the held replies: B's repairs, then a release's detach, so the create resumes and decides.
				await answerSwitches(bridge, back);
				for (const rpc of back.pending("detach"))
					await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				const erroneous = back.pending("removeTab");
				for (const rpc of erroneous) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				expect(erroneous).toEqual([]);
				const lost = "relay extension socket lost: a new socket replaced it";
				if (restore === "replacing-hello-changed-url") {
					expect(bridge.listTargets()).toContainEqual(
						expect.objectContaining({ id: targetId(2, "page", run), url: replacement.url }),
					);
					expectCommandError(c, id);
					expect(errorMessage(c, id)).toContain(lost);
					return;
				}
				if (restore === "replacing-hello-held") {
					expectNoRetirementSince(d, start);
					expect(back.rpcs("detach")).toEqual([]);
					expectCommandError(c, id);
					expect(errorMessage(c, id)).toContain(lost);
					await expectPageUsable(bridge, back, d, dc, held);
				} else {
					expectCommandError(c, id);
					expect(errorMessage(c, id)).toContain(lost);
					const fresh = request(bridge, dc, "Target.attachToTarget", {
						targetId: targetId(2, "page", run),
						flatten: true,
					});
					await flush();
					for (const rpc of back.pending("attach"))
						await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
					expect(d.attachedSessions()).toEqual([session(d, fresh)]);
				}
				// A later same-run hello that lists B drains no queued close.
				bridge.extMessage(back, helloWith([replacement], [2], run));
				await flush();
				expect(back.rpcs("removeTab")).toEqual([]);
			},
		);

		// M-F2-queue: the create's close of tab 2 failed while no object held the key, so it was queued for the next
		// hello. A live object at U that D drives before that hello is not the tab the create opened, and the draining
		// hello must not close it; only an object the draining hello itself creates at U is that unreturned tab.
		const queueCases = (["named", "sessionless"] as const).flatMap(identity =>
			(["same-socket", "replacement"] as const).flatMap(hello =>
				(["live", "hello"] as const).map(restore => ({ identity, hello, restore })),
			),
		);
		it.each(queueCases)(
			"does not close a replacement that appeared after the close was queued ($identity, $hello, $restore)",
			async ({ identity, hello, restore }) => {
				const { bridge, ext, run, c, id, create, created } = await createWithAutoAttach(identity);
				await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: created } });
				const attaches = ext.pending("attach");
				expect(attaches.map(rpc => rpc.tabId)).toEqual([2]);
				// The omission retires the created object while its attach `a` is out; `a` then succeeds.
				bridge.extMessage(ext, helloWith([], [], run));
				await flush();
				await answerCapturedRpc(bridge, ext, attaches[0]!, { ok: true, result: {} });
				// The create closes tab 2 by key and URL; Chrome refuses, so the close waits for the next hello.
				const refused = ext.pending("removeTab");
				expect(refused.map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, ext, refused[0]!, { ok: false, error: "dragging" });
				expectCommandError(c, id);
				// Once the create decided, the retired object's unheld attachment from `a` is released; a new object's
				// attach waits for that detach, so answer it by captured id.
				for (const rpc of ext.pending("detach"))
					await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
				// D drives a live object at U that appears before that hello.
				let holder: { d: FakeCdpSocket; dc: number; page: string; start: number } | undefined;
				if (restore === "live") {
					await deliverFrame(bridge, ext, { t: "tabUpdated", tab: created });
					const b = ext.pending("attach");
					expect(b.map(rpc => rpc.tabId)).toEqual([2]);
					const d = new FakeCdpSocket();
					const dc = bridge.cdpConnected(d);
					await flush();
					const pageCommand = request(bridge, dc, "Target.attachToTarget", {
						targetId: targetId(2, "page", run),
						flatten: true,
					});
					await flush();
					await answerCapturedRpc(bridge, ext, b[0]!, { ok: true, result: {} });
					const page = session(d, pageCommand);
					holder = { d, dc, page, start: d.messages.length };
				}
				// The draining hello lists tab 2 at U: attached for the live object, else as an object it creates.
				const attached = restore === "live" ? [2] : [];
				let drainer = ext;
				if (hello === "same-socket") {
					bridge.extMessage(ext, helloWith([created], attached, run));
				} else {
					drainer = new FakeExtSocket();
					await connectInstanceEach(bridge, drainer, "chrome", [created], attached, run);
				}
				await flush();
				const closes = drainer.pending("removeTab");
				if (restore === "hello") {
					// Guard: the draining hello created this object, so it is the tab the queued close names.
					expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
					await answerCapturedRpc(bridge, drainer, closes[0]!, { ok: true, result: {} });
					await deliverFrame(bridge, drainer, { t: "tabRemoved", tabId: 2 });
					return;
				}
				for (const rpc of closes) await answerCapturedRpc(bridge, drainer, rpc, { ok: true, result: {} });
				expect(closes).toEqual([]);
				const { d, dc, page, start } = holder!;
				expectNoRetirementSince(d, start);
				await expectPageUsable(bridge, drainer, d, dc, page);
			},
		);

		/**
		 * M-F2-await and M-F2-repeated's start: a browser listing tab 2 at U, C connected, and C's explicit close of tab
		 * 2, whose `removeTab` RPC is returned unanswered. The same socket's omission hello then retires tab 2's object
		 * while that close waits.
		 */
		async function closeAcrossOmission(identity: PeerIdentity, discover: boolean) {
			const run = identity === "named" ? "run-1" : "";
			const current = tab({ tabId: 2, url: U });
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			await connectInstanceEach(bridge, ext, "chrome", [current], [], run);
			await flush();
			const c = new FakeCdpSocket();
			const cc = bridge.cdpConnected(c);
			await flush();
			if (discover) {
				request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
				await flush();
			}
			const closeId = request(bridge, cc, "Target.closeTarget", { targetId: targetId(2, "page", run) });
			await flush();
			const closes = ext.pending("removeTab");
			expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
			bridge.extMessage(ext, helloWith([], [], run));
			await flush();
			return { bridge, ext, run, current, c, closeId, close: closes[0]! };
		}

		/** D attaches tab 2's page by `Target.attachToTarget`; its one attach RPC is answered by captured id. */
		async function holdPage(bridge: RelayBridge, ext: FakeExtSocket, run: string) {
			const d = new FakeCdpSocket();
			const dc = bridge.cdpConnected(d);
			await flush();
			const pageCommand = request(bridge, dc, "Target.attachToTarget", {
				targetId: targetId(2, "page", run),
				flatten: true,
			});
			await flush();
			const attaches = ext.pending("attach");
			expect(attaches.map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(bridge, ext, attaches[0]!, { ok: true, result: {} });
			const page = session(d, pageCommand);
			return { d, dc, page, start: d.messages.length };
		}

		// M-F2-await: C's close of tab 2 was still pending when the omission retired its object, and tab 2 came back
		// as another object, which D drives, before a new socket replaced the one the close went out on. The close named
		// the retired object, so the replacement drain must not retry it against D's object.
		const awaitCases = (["named", "sessionless"] as const).flatMap(identity =>
			(["live", "earlier-hello"] as const).map(restore => ({ identity, restore })),
		);
		it.each(awaitCases)(
			"does not retry a pending close against a replacement that appeared while it waited ($identity, $restore)",
			async ({ identity, restore }) => {
				const { bridge, ext, run, current, c, closeId } = await closeAcrossOmission(identity, true);
				if (restore === "live") {
					await deliverFrame(bridge, ext, { t: "tabUpdated", tab: current });
				} else {
					bridge.extMessage(ext, helloWith([current], [], run));
					await flush();
				}
				const { d, dc, page, start } = await holdPage(bridge, ext, run);
				const back = new FakeExtSocket();
				await connectInstanceEach(bridge, back, "chrome", [current], [2], run);
				await flush();
				const erroneous = back.pending("removeTab");
				for (const rpc of erroneous) await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
				expect(erroneous).toEqual([]);
				expectCommandError(c, closeId, "relay extension socket lost: a new socket replaced it");
				expectNoRetirementSince(d, start);
				await expectPageUsable(bridge, back, d, dc, page, 2);
			},
		);

		/**
		 * M-F2-repeated, one cell: C's close of tab 2 fails by `failure` after the omission, and a later same-socket
		 * hello lists tab 2 at U. For `earlier-hello-held`, an earlier same-socket hello restored tab 2 before the
		 * failure and D holds that object's page; for `draining-hello`, the later hello creates the object.
		 */
		async function drainAfterRepeatedHello(
			failure: "chrome-error" | "timeout",
			identity: PeerIdentity,
			restore: "earlier-hello-held" | "draining-hello",
		): Promise<void> {
			const { bridge, ext, run, current, c, closeId, close } = await closeAcrossOmission(identity, false);
			const held = restore === "earlier-hello-held";
			let holder: { d: FakeCdpSocket; dc: number; page: string; start: number } | undefined;
			if (held) {
				bridge.extMessage(ext, helloWith([current], [], run));
				await flush();
				holder = await holdPage(bridge, ext, run);
			}
			if (failure === "timeout") {
				jest.advanceTimersByTime(20_000);
				await flush();
			} else {
				await answerCapturedRpc(bridge, ext, close, { ok: false, error: "dragging" });
			}
			expectCommandError(
				c,
				closeId,
				failure === "timeout" ? "extension rpc 'removeTab' timed out after 20000ms" : "dragging",
			);
			const failedAt = ext.rpcs("removeTab").length;
			bridge.extMessage(ext, helloWith([current], held ? [2] : [], run));
			await flush();
			const closes = ext.rpcs("removeTab").slice(failedAt);
			if (!held) {
				// Guard: the draining hello created this object, so it is the tab the queued close names.
				expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, ext, closes[0]!, { ok: true, result: {} });
				await deliverFrame(bridge, ext, { t: "tabRemoved", tabId: 2 });
				return;
			}
			for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			expect(closes).toEqual([]);
			const { d, dc, page, start } = holder!;
			expectNoRetirementSince(d, start);
			expect(ext.rpcs("detach")).toEqual([]);
			await expectPageUsable(bridge, ext, d, dc, page, 2);
		}

		// M-F2-repeated: C's close failed after the omission and was queued for the next hello. An object an earlier
		// hello restored, which D holds, is not the object the close named, so the next hello's drain must leave it open;
		// only an object the draining hello itself creates at U is closed.
		const repeatedCases = (["chrome-error", "timeout"] as const).flatMap(failure =>
			(["named", "sessionless"] as const).flatMap(identity =>
				(["earlier-hello-held", "draining-hello"] as const).map(restore => ({ failure, identity, restore })),
			),
		);
		it.each(repeatedCases.filter(cell => cell.failure === "chrome-error"))(
			"does not drain a queued close into a replacement an earlier hello restored ($failure, $identity, $restore)",
			async ({ failure, identity, restore }) => {
				await drainAfterRepeatedHello(failure, identity, restore);
			},
		);

		// The `timeout` cells of M-F2-repeated, with AF1's containment: a fake clock from the start, an
		// unhandled-rejection collector and the afterEach body wait, all restored in finally.
		describe("M-F2-repeated timeout cells", () => {
			// bun ends a cell that fails on an unhandled rejection while its body still runs: the next case waits for that
			// body, so its finally restores the clock and the listener before any later case starts.
			let repeatedBody: Promise<void> | undefined;
			// Set once bun has ended the running cell and started its afterEach.
			let repeatedEnded = false;
			afterEach(async () => {
				repeatedEnded = true;
				if (repeatedBody) await Promise.allSettled([repeatedBody]);
				repeatedBody = undefined;
			});
			it.each(repeatedCases.filter(cell => cell.failure === "timeout"))(
				"does not drain a queued close into a replacement an earlier hello restored ($failure, $identity, $restore)",
				async ({ failure, identity, restore }) => {
					repeatedEnded = false;
					repeatedBody = (async () => {
						jest.useFakeTimers();
						const unhandled: unknown[] = [];
						const onUnhandled = (reason: unknown) => {
							unhandled.push(reason);
						};
						process.on("unhandledRejection", onUnhandled);
						try {
							await drainAfterRepeatedHello(failure, identity, restore);
							// As AF1: run out every RPC deadline still on the fake clock, then give a rejection left
							// unhandled one real macrotask to reach the collector.
							jest.advanceTimersByTime(25_000);
							await flush();
							jest.useRealTimers();
							await nextMacrotask();
							expect(unhandled).toEqual([]);
						} finally {
							jest.useRealTimers();
							// After a failed assertion too: a rejection left unhandled surfaces in this cell, never in a
							// later case.
							await nextMacrotask();
							process.off("unhandledRejection", onUnhandled);
						}
					})();
					try {
						await repeatedBody;
					} catch (error) {
						// A cell bun already ended has failed on that rejection; its body's later error would only print
						// between tests.
						if (!repeatedEnded) throw error;
					}
				},
			);
		});

		// M-F2-enqueue: C's close failed while a live object that D drives held tab 2, so the close may not be queued
		// against it. A queue entry would also hold the idle extension update ("tab closes queued") after every client
		// left, though no hello may ever drain it into D's object.
		it.each([{ identity: "named" }, { identity: "sessionless" }] as const)(
			"does not hold an extension update behind a close it may not queue against a live replacement ($identity)",
			async ({ identity }) => {
				const run = identity === "named" ? "run-1" : "";
				const extensionId = "abcdefghijklmnopabcdefghijklmnop";
				const versions = { ompVersion: "18.6.1", reloadProtocol: 1 };
				const current = tab({ tabId: 2, url: U });
				const { bridge, calls } = bridgeWithUpdater();
				const ext = new FakeExtSocket();
				const c = new FakeCdpSocket();
				const cc = bridge.cdpConnected(c);
				await flush();
				bridge.extConnected(ext, extensionId);
				await flush();
				bridge.extMessage(ext, helloFrame([current], [], run, versions));
				await flush();
				const closeId = request(bridge, cc, "Target.closeTarget", { targetId: targetId(2, "page", run) });
				await flush();
				const closes = ext.pending("removeTab");
				expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
				bridge.extMessage(ext, helloFrame([], [], run, versions));
				await flush();
				await deliverFrame(bridge, ext, { t: "tabUpdated", tab: current });
				const { dc, page } = await holdPage(bridge, ext, run);
				await answerCapturedRpc(bridge, ext, closes[0]!, { ok: false, error: "dragging" });
				expectCommandError(c, closeId, "dragging");
				const failedAt = ext.rpcs("removeTab").length;
				request(bridge, dc, "Target.detachFromTarget", { sessionId: page });
				await flush();
				bridge.cdpClosed(cc);
				await flush();
				bridge.cdpClosed(dc);
				await flush();
				for (const rpc of ext.pending("detach"))
					await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
				expect(ext.rpcs("removeTab").slice(failedAt)).toEqual([]);
				expect(calls).toEqual([extensionId]);
			},
		);

		// M-F2-restored, guard: the create's close of tab 2 was in flight when a new socket replaced its own, and the
		// replacing hello restored tab 2 at U as a new object nobody holds. That object is the unreturned tab, so the
		// replacement drain must still close it.
		it.each([{ identity: "named" }, { identity: "sessionless" }] as const)(
			"closes an omitted created tab that the replacing socket's hello restores ($identity)",
			async ({ identity }) => {
				const { bridge, ext, run, c, id, create, created } = await createWithAutoAttach(identity);
				await answerCapturedRpc(bridge, ext, create, { ok: true, result: { tab: created } });
				const attaches = ext.pending("attach");
				expect(attaches.map(rpc => rpc.tabId)).toEqual([2]);
				bridge.extMessage(ext, helloWith([], [], run));
				await flush();
				await answerCapturedRpc(bridge, ext, attaches[0]!, { ok: true, result: {} });
				// The create's close of tab 2 goes out on `ext` and stays unanswered.
				expect(ext.pending("removeTab").map(rpc => rpc.tabId)).toEqual([2]);
				const back = new FakeExtSocket();
				await connectInstanceEach(bridge, back, "chrome", [created], [], run);
				await flush();
				const closes = back.pending("removeTab");
				expect(closes.map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, back, closes[0]!, { ok: true, result: {} });
				await deliverFrame(bridge, back, { t: "tabRemoved", tabId: 2 });
				expectCommandError(c, id);
			},
		);

		/**
		 * M-F3, one cell: D1, tab 2's detach committed on `f.ext`, settles by `settlement` (`pending` leaves it held)
		 * while B's restricted-URL release, bound to D1 before D1 went out, still waits behind its held switch replies.
		 * A new socket `back` then replaces `f.ext`, and its hello reports tab 2 attached: at B's page before it became
		 * restricted for an `eligible` probe, at `chrome://settings/` for a `restricted` one.
		 */
		async function releaseAcrossSettledDetach(
			settlement: "error" | "timeout" | "success" | "pending",
			probe: "eligible" | "restricted",
		): Promise<void> {
			const f = await boundRelease(settlement === "timeout");
			if (settlement === "timeout") {
				// As K2: D1's deadline passes; B's switch frames went out 1 ms later, so theirs has not.
				jest.advanceTimersByTime(19_999);
				await flush();
			} else if (settlement !== "pending") {
				await answerCapturedRpc(
					f.bridge,
					f.ext,
					f.detach,
					settlement === "error" ? { ok: false, error: "Chrome refused detach" } : { ok: true, result: {} },
				);
			}
			// B's release has not reached its commit step: its switch replies are still held on `f.ext`.
			expect(f.ext.pending("send").filter(rpc => rpc.method === FOCUS || rpc.method === CHOOSER)).toHaveLength(2);
			const back = new FakeExtSocket();
			const reported = probe === "restricted" ? { ...f.current, url: "chrome://settings/" } : f.current;
			await connectInstanceEach(f.bridge, back, "chrome", [reported], [2], "run-1");
			await flush();
			if (probe === "eligible") {
				// The hello repairs the reported attachment's switches on `back`, and B's release waits behind those
				// repairs: nothing is detached or attached yet.
				expect(back.rpcs("detach")).toEqual([]);
				expect(back.rpcs("attach")).toEqual([]);
				expect(back.pending("send").filter(rpc => rpc.method === FOCUS || rpc.method === CHOOSER)).toHaveLength(2);
				await answerSwitches(f.bridge, back);
			}
			// The hello repairs no restricted tab's switches, so B's release decided during the hello's drain.
			const detaches = back.pending("detach");
			expect(detaches.map(rpc => rpc.tabId)).toEqual([2]);
			await answerCapturedRpc(f.bridge, back, detaches[0]!, { ok: true, result: {} });
			expect(back.rpcs("detach").filter(rpc => rpc.tabId === 2)).toHaveLength(1);
			expect(f.ext.rpcs("detach")).toEqual([f.detach]);
			const targets = request(f.bridge, f.conn, "Target.getTargets");
			await flush();
			expect(f.cdp.messages.find(message => message.id === targets)).toMatchObject({
				result: {
					targetInfos:
						probe === "eligible" ? [expect.objectContaining({ targetId: targetId(2), attached: false })] : [],
				},
			});
		}

		// M-F3: D1 settled before a new socket replaced the one it went out on. The socket-loss purge finds bound
		// releases only through the key's committed detach, which D1's settlement cleared, so B's release still joins
		// D1 on the new socket and sends no detach of its own: the attachment the replacing hello reports stays in
		// Chrome with no client holding it. Guard: a D1 still pending at the loss is purged, and B detaches on `back`.
		const settledDetachCases: Array<{
			settlement: "error" | "timeout" | "success" | "pending";
			probe: "eligible" | "restricted";
		}> = [
			{ settlement: "error", probe: "eligible" },
			{ settlement: "timeout", probe: "eligible" },
			{ settlement: "success", probe: "eligible" },
			{ settlement: "success", probe: "restricted" },
			{ settlement: "pending", probe: "eligible" },
		];
		it.each(settledDetachCases.filter(cell => cell.settlement !== "timeout"))(
			"sends a surviving pre-commit release's own detach on the replacing socket after its bound detach settled ($settlement, $probe)",
			async ({ settlement, probe }) => {
				await releaseAcrossSettledDetach(settlement, probe);
			},
		);

		// The `timeout` cell of M-F3, with AF1's containment: a fake clock from the start, an unhandled-rejection
		// collector and the afterEach body wait, all restored in finally.
		describe("M-F3 timeout cell", () => {
			// bun ends a cell that fails on an unhandled rejection while its body still runs: the next case waits for that
			// body, so its finally restores the clock and the listener before any later case starts.
			let settledBody: Promise<void> | undefined;
			// Set once bun has ended the running cell and started its afterEach.
			let settledEnded = false;
			afterEach(async () => {
				settledEnded = true;
				if (settledBody) await Promise.allSettled([settledBody]);
				settledBody = undefined;
			});
			it.each(settledDetachCases.filter(cell => cell.settlement === "timeout"))(
				"sends a surviving pre-commit release's own detach on the replacing socket after its bound detach settled ($settlement, $probe)",
				async ({ settlement, probe }) => {
					settledEnded = false;
					settledBody = (async () => {
						jest.useFakeTimers();
						const unhandled: unknown[] = [];
						const onUnhandled = (reason: unknown) => {
							unhandled.push(reason);
						};
						process.on("unhandledRejection", onUnhandled);
						try {
							await releaseAcrossSettledDetach(settlement, probe);
							// As AF1: run out every RPC deadline still on the fake clock, then give a rejection left
							// unhandled one real macrotask to reach the collector.
							jest.advanceTimersByTime(25_000);
							await flush();
							jest.useRealTimers();
							await nextMacrotask();
							expect(unhandled).toEqual([]);
						} finally {
							jest.useRealTimers();
							// After a failed assertion too: a rejection left unhandled surfaces in this cell, never in a
							// later case.
							await nextMacrotask();
							process.off("unhandledRejection", onUnhandled);
						}
					})();
					try {
						await settledBody;
					} catch (error) {
						// A cell bun already ended has failed on that rejection; its body's later error would only print
						// between tests.
						if (!settledEnded) throw error;
					}
				},
			);
		});

		type TimeoutAttachConsumer = "explicit" | "initial" | "hello" | "helper" | "create";
		const attachTimeoutCause = "extension rpc 'attach' timed out after 20000ms";

		/** AF1's five consumer setups, with tab 2's attach left unanswered rather than throwing on send. */
		async function pendingAttachForConsumer(consumer: TimeoutAttachConsumer) {
			const current = tab({ tabId: 2, url: U });
			const other = tab({ tabId: 1, url: "https://example.com/other" });
			const listed = consumer === "helper" ? [] : consumer === "create" ? [other] : [current];
			const { bridge, ext, c, cc } = await openBridge(listed);
			const discover = request(bridge, cc, "Target.setDiscoverTargets", { discover: true });
			await flush();
			expectSuccess(c, discover);
			let sender = ext;
			let held: string | undefined;
			let id: number;
			if (consumer === "explicit") {
				id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
				await flush();
			} else if (consumer === "initial") {
				id = request(bridge, cc, "Target.setAutoAttach", autoAttachParams);
				await flush();
			} else if (consumer === "hello") {
				id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
				await flush();
				const first = ext.pending("attach");
				expect(first.map(rpc => rpc.tabId)).toEqual([2]);
				await answerCapturedRpc(bridge, ext, first[0]!, { ok: true, result: {} });
				held = session(c, id);
				bridge.extClosed(ext);
				await flush();
				sender = new FakeExtSocket();
				await connectInstanceEach(bridge, sender, "chrome", [current], [], "run-1");
				await flush();
			} else {
				id = request(bridge, cc, "Target.setAutoAttach", autoAttachParams);
				await flush();
				if (consumer === "helper") {
					expectSuccess(c, id);
					await deliverFrame(bridge, ext, { t: "tabCreated", tab: current });
				} else {
					const offered = ext.pending("attach");
					expect(offered.map(rpc => rpc.tabId)).toEqual([1]);
					await answerCapturedRpc(bridge, ext, offered[0]!, { ok: true, result: {} });
					expectSuccess(c, id);
					id = request(bridge, cc, "Target.createTarget", { url: U });
					await flush();
					const creates = ext.pending("createTab");
					expect(creates).toHaveLength(1);
					await answerCapturedRpc(bridge, ext, creates[0]!, { ok: true, result: { tab: current } });
				}
			}
			const attaches = sender.pending("attach").filter(rpc => rpc.tabId === 2);
			expect(attaches).toHaveLength(1);
			return { bridge, ext: sender, c, cc, id, held, current, attach: attaches[0]! };
		}

		// M-AT1: an unanswered attach is not Chrome refusing the page. Each consumer must preserve its target or held
		// session; an unreturned create still closes its own tab, but reports the timeout rather than a refusal.
		describe("M-AT1 attach timeout consumers", () => {
			let timeoutBody: Promise<void> | undefined;
			let timeoutEnded = false;
			afterEach(async () => {
				timeoutEnded = true;
				if (timeoutBody) await Promise.allSettled([timeoutBody]);
				timeoutBody = undefined;
			});
			it.each((["explicit", "initial", "hello", "helper", "create"] as const).map(consumer => ({ consumer })))(
				"does not treat an attach timeout as a Chrome refusal ($consumer)",
				async ({ consumer }) => {
					timeoutEnded = false;
					timeoutBody = (async () => {
						jest.useFakeTimers();
						const unhandled: unknown[] = [];
						const onUnhandled = (reason: unknown) => {
							unhandled.push(reason);
						};
						process.on("unhandledRejection", onUnhandled);
						try {
							const { bridge, ext, c, cc, id, held } = await pendingAttachForConsumer(consumer);
							jest.advanceTimersByTime(20_000);
							await flush();
							// Settlement alone never retries the timed-out attach.
							expect(ext.rpcs("attach").filter(rpc => rpc.tabId === 2)).toHaveLength(1);
							if (consumer === "hello") {
								expect(
									c.messages.filter(
										message =>
											message.method === "Target.detachedFromTarget" &&
											(message.params as { sessionId?: unknown } | undefined)?.sessionId === held,
									),
								).toEqual([]);
								expect(c.messages.filter(message => message.method === "OMP.debuggerDetached")).toEqual([]);
							} else if (consumer === "create") {
								const closes = ext.pending("removeTab");
								for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
								expectCommandError(c, id);
								expect(errorMessage(c, id)).not.toContain("Chrome refused to attach");
								expect(errorMessage(c, id)).toBe(
									`Cannot attach to the new tab ${instanceCode("chrome/run-1")}:2: ${attachTimeoutCause}`,
								);
								expect(errorMessage(c, id).split(attachTimeoutCause)).toHaveLength(2);
								expect(ext.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([2]);
								expect(targetNotices(c, targetId(1), "Target.targetDestroyed")).toEqual([]);
							} else {
								if (consumer === "explicit") {
									expectCommandError(c, id);
									expect(errorMessage(c, id).split(attachTimeoutCause)).toHaveLength(2);
								} else if (consumer === "initial") {
									expectSuccess(c, id);
								}
								expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toEqual([]);
								expect(bridge.listTargets()).toContainEqual(expect.objectContaining({ id: targetId(2) }));
								const before = ext.rpcs("attach").length;
								const fresh = request(bridge, cc, "Target.attachToTarget", {
									targetId: targetId(2),
									flatten: true,
								});
								await flush();
								const attaches = ext.rpcs("attach").slice(before);
								expect(attaches.map(rpc => rpc.tabId)).toEqual([2]);
								await answerCapturedRpc(bridge, ext, attaches[0]!, { ok: true, result: {} });
								const page = session(c, fresh);
								expectSuccess(c, fresh, { sessionId: page });
								await expectPageUsable(bridge, ext, c, cc, page);
							}
							jest.advanceTimersByTime(25_000);
							await flush();
							jest.useRealTimers();
							await nextMacrotask();
							expect(unhandled).toEqual([]);
						} finally {
							jest.useRealTimers();
							await nextMacrotask();
							process.off("unhandledRejection", onUnhandled);
						}
					})();
					try {
						await timeoutBody;
					} catch (error) {
						// As AF1: only skip a second report after Bun already failed and ended this cell.
						if (!timeoutEnded) throw error;
					}
				},
			);
		});

		// M-AT1-control: only a typed timeout is transport failure. Chrome's answered error remains a refusal even
		// when its text is identical to the timeout's.
		it("keeps an answered refusal whose text matches a timeout as a Chrome refusal", async () => {
			const { bridge, ext, c, cc, id, attach } = await pendingAttachForConsumer("explicit");
			await answerCapturedRpc(bridge, ext, attach, { ok: false, error: attachTimeoutCause });
			expectCommandError(c, id);
			expect(targetNotices(c, targetId(2), "Target.targetDestroyed")).toHaveLength(1);
			expect(bridge.listTargets()).not.toContainEqual(expect.objectContaining({ id: targetId(2) }));
			const before = ext.rpcs("attach").length;
			const again = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(2), flatten: true });
			await flush();
			expectCommandError(c, again);
			expect(ext.rpcs("attach").slice(before)).toEqual([]);
		});

		// M-AT2: an attach has no late-result handler. Neither a late success nor its duplicate may mint a session or
		// start cleanup after its timeout.
		describe("M-AT2 late attach answers", () => {
			let lateBody: Promise<void> | undefined;
			let lateEnded = false;
			afterEach(async () => {
				lateEnded = true;
				if (lateBody) await Promise.allSettled([lateBody]);
				lateBody = undefined;
			});
			it("ignores an attach answer that arrives after its timeout", async () => {
				lateEnded = false;
				lateBody = (async () => {
					jest.useFakeTimers();
					const unhandled: unknown[] = [];
					const onUnhandled = (reason: unknown) => {
						unhandled.push(reason);
					};
					process.on("unhandledRejection", onUnhandled);
					try {
						const { bridge, ext, c, id, attach } = await pendingAttachForConsumer("explicit");
						jest.advanceTimersByTime(20_000);
						await flush();
						expectCommandError(c, id);
						const start = ext.messages.length;
						jest.advanceTimersByTime(10_000);
						await flush();
						await answerCapturedRpc(bridge, ext, attach, { ok: true, result: {} });
						jest.advanceTimersByTime(60_000);
						await flush();
						await answerCapturedRpc(bridge, ext, attach, { ok: true, result: {} });
						expect(
							ext.messages
								.slice(start)
								.filter(frame => frame.t === "rpc" && ["detach", "removeTab", "attach"].includes(frame.op)),
						).toEqual([]);
						expect(ext.rpcs("detach")).toEqual([]);
						expect(ext.rpcs("removeTab")).toEqual([]);
						expect(ext.rpcs("attach")).toEqual([attach]);
						expect(c.messages.filter(message => message.method === "Target.attachedToTarget")).toEqual([]);
						jest.useRealTimers();
						await nextMacrotask();
						expect(unhandled).toEqual([]);
					} finally {
						jest.useRealTimers();
						await nextMacrotask();
						process.off("unhandledRejection", onUnhandled);
					}
				})();
				try {
					await lateBody;
				} catch (error) {
					if (!lateEnded) throw error;
				}
			});
		});

		// M-AT1-replaced: the original create's timeout must not close another object that acquired the same tab key.
		describe("M-AT1-replaced attach timeout", () => {
			let replacedBody: Promise<void> | undefined;
			let replacedEnded = false;
			afterEach(async () => {
				replacedEnded = true;
				if (replacedBody) await Promise.allSettled([replacedBody]);
				replacedBody = undefined;
			});
			it("does not close a replacement when a create's attach times out after it was replaced", async () => {
				replacedEnded = false;
				replacedBody = (async () => {
					jest.useFakeTimers();
					const unhandled: unknown[] = [];
					const onUnhandled = (reason: unknown) => {
						unhandled.push(reason);
					};
					process.on("unhandledRejection", onUnhandled);
					try {
						const { bridge, ext, c, cc, id, current, attach } = await pendingAttachForConsumer("create");
						// As boundRelease(true): the replacement's deadline is 1 ms later than the original's.
						jest.advanceTimersByTime(1);
						await flush();
						bridge.extMessage(ext, helloWith([]));
						await flush();
						const replacement = { ...current, title: "Replacement" };
						await deliverFrame(bridge, ext, { t: "tabUpdated", tab: replacement });
						const own = ext.pending("attach").filter(rpc => rpc.tabId === 2 && rpc.id !== attach.id);
						expect(own).toHaveLength(1);
						await answerCapturedRpc(bridge, ext, own[0]!, { ok: true, result: {} });
						jest.advanceTimersByTime(19_999);
						await flush();
						expectCommandError(
							c,
							id,
							`Cannot attach to the new tab ${instanceCode("chrome/run-1")}:2: it was replaced during the attach`,
						);
						expect(ext.rpcs("removeTab")).toEqual([]);
						expect(bridge.listTargets()).toContainEqual(
							expect.objectContaining({ id: targetId(2), url: U, title: replacement.title }),
						);
						const fresh = request(bridge, cc, "Target.attachToTarget", {
							targetId: targetId(2),
							flatten: true,
						});
						await flush();
						const page = session(c, fresh);
						expectSuccess(c, fresh, { sessionId: page });
						await expectPageUsable(bridge, ext, c, cc, page);
						jest.advanceTimersByTime(25_000);
						await flush();
						jest.useRealTimers();
						await nextMacrotask();
						expect(unhandled).toEqual([]);
					} finally {
						jest.useRealTimers();
						await nextMacrotask();
						process.off("unhandledRejection", onUnhandled);
					}
				})();
				try {
					await replacedBody;
				} catch (error) {
					if (!replacedEnded) throw error;
				}
			});
		});

		// M-AT1-departed: the timeout's owned-tab close still runs once, but its answer may not reply to a departed
		// creator. This is causal for Fix-M-N1's post-cleanup connection check, not Fix-M-AT1.
		describe("M-AT1-departed attach timeout", () => {
			let departedBody: Promise<void> | undefined;
			let departedEnded = false;
			afterEach(async () => {
				departedEnded = true;
				if (departedBody) await Promise.allSettled([departedBody]);
				departedBody = undefined;
			});
			it("closes the unreturned tab once when a departed creator's attach times out", async () => {
				departedEnded = false;
				departedBody = (async () => {
					jest.useFakeTimers();
					const unhandled: unknown[] = [];
					const onUnhandled = (reason: unknown) => {
						unhandled.push(reason);
					};
					process.on("unhandledRejection", onUnhandled);
					try {
						const { bridge, ext, c, cc } = await pendingAttachForConsumer("create");
						bridge.cdpClosed(cc);
						await flush();
						const departedAt = c.messages.length;
						jest.advanceTimersByTime(20_000);
						await flush();
						const closes = ext.pending("removeTab");
						for (const rpc of closes) await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
						expect(ext.rpcs("removeTab").map(rpc => rpc.tabId)).toEqual([2]);
						expect(c.messages.slice(departedAt)).toEqual([]);
						jest.advanceTimersByTime(25_000);
						await flush();
						jest.useRealTimers();
						await nextMacrotask();
						expect(unhandled).toEqual([]);
					} finally {
						jest.useRealTimers();
						await nextMacrotask();
						process.off("unhandledRejection", onUnhandled);
					}
				})();
				try {
					await departedBody;
				} catch (error) {
					if (!departedEnded) throw error;
				}
			});
		});
	});
});

// ---- RC-R1 and RC-R2: counted early replay (table v19, Tables 4A and 4B) ----
//
// Each row drives the public frames of a new extension socket, the only kind of socket whose frames the relay keeps
// until its hello, and drains after every frame. Predictions are source-derived at H8 (d2196fcd), not run results:
// `#applyEarlyEvents` skips counted upserts (bridge.ts:1024-1034), and replayed upserts and detaches reconcile grouping
// at once (bridge.ts:2499, :2426). Rows marked guard earn no fix credit.

/** An extension frame, or a `tabUpdated` with the URL-change marker a newer extension sends (`urlChanged: true`). */
type ReplayFrame = ExtToRelayMessage | (Extract<ExtToRelayMessage, { t: "tabUpdated" }> & { urlChanged?: true });

const RC_A = "https://example.com/a";
const RC_B = "https://example.com/b";
const RC_GROUP = { title: "omp", color: "cyan" };

async function deliverWire(bridge: RelayBridge, socket: FakeExtSocket, frame: ReplayFrame): Promise<void> {
	bridge.extMessage(socket, JSON.stringify(frame));
	await flush();
}

/** Deliver instance "chrome" (run-1)'s hello listing `tabs`, `count` tab events of its socket before that list. */
async function deliverHello(
	bridge: RelayBridge,
	socket: FakeExtSocket,
	tabs: TabSnapshot[],
	count: number,
): Promise<void> {
	bridge.extMessage(socket, helloFrame(tabs, [], "run-1", { tabEventsBeforeSnapshot: count }));
	await flush();
}

/** The extension's socket closes; returns its next socket, connected and without a hello yet. */
async function reconnectSocket(bridge: RelayBridge, ext: FakeExtSocket): Promise<FakeExtSocket> {
	bridge.extClosed(ext);
	await flush();
	const back = new FakeExtSocket();
	bridge.extConnected(back);
	await flush();
	return back;
}

/**
 * Table 4A's prefix: instance "chrome" (run-1) lists `known`, client `c` connects and stays connected, and the
 * extension's socket closes after the `live` frames. Returns the next socket, which keeps frames until its hello.
 */
async function rcR1Reconnect(known: TabSnapshot[], live: ReplayFrame[] = []) {
	const bridge = new RelayBridge({});
	const ext = new FakeExtSocket();
	await connectInstanceEach(bridge, ext, "chrome", known, [], "run-1");
	await flush();
	const c = new FakeCdpSocket();
	const cc = bridge.cdpConnected(c);
	await flush();
	for (const frame of live) await deliverWire(bridge, ext, frame);
	const back = await reconnectSocket(bridge, ext);
	return { bridge, c, cc, back };
}

/** Client `cc` attaches to tab 1: one fresh attach RPC goes out, and Chrome's success gives the client a session. */
async function expectFreshAttach(
	bridge: RelayBridge,
	back: FakeExtSocket,
	c: FakeCdpSocket,
	cc: number,
): Promise<void> {
	expect(back.pending("attach")).toEqual([]);
	const id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(1), flatten: true });
	await flush();
	const attaches = back.pending("attach");
	expect(attaches.map(rpc => rpc.tabId)).toEqual([1]);
	await answerCapturedRpc(bridge, back, attaches[0]!, { ok: true, result: {} });
	const replies = c.messages.filter(message => message.id === id);
	expect(replies).toEqual([{ id, result: { sessionId: expect.any(String) } }]);
}

/** Client `cc`'s attach to tab 1, at `url`, fails with the user's cancel and asks Chrome nothing. */
async function expectUserCancelRefusal(
	bridge: RelayBridge,
	back: FakeExtSocket,
	c: FakeCdpSocket,
	cc: number,
	url: string,
): Promise<void> {
	const id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(1), flatten: true });
	await flush();
	expect(back.pending("attach")).toEqual([]);
	const key = `${instanceCode("chrome/run-1")}:1`;
	expectCommandError(c, id, `Cannot attach to tab ${key} (${url}): the user cancelled Chrome's debugging bar`);
}

// Causal for Fix-RC-R1. Predicted at H8: fails at the listing assertion. The hello's tab list already shows B, the
// replayed cancel then refuses the tab (bridge.ts:2424), and the counted update that lifts it is skipped.
it("RC-R1-known / marked navigation: a known tab is listed and attachable after a replayed cancel then a marked update to B", async () => {
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 1, url: RC_A })]);
	try {
		await deliverWire(bridge, back, { t: "detached", tabId: 1, reason: "canceled_by_user" });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B }), urlChanged: true });
		await deliverHello(bridge, back, [tab({ tabId: 1, url: RC_B })], 1);
		expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([[targetId(1), RC_B]]);
		await expectFreshAttach(bridge, back, c, cc);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

// Causal for Fix-RC-R1, from an older extension that sends no marker: the URL the relay knew before the hello is the
// evidence. Predicted at H8: fails at the listing assertion, as RC-R1-known does.
it("RC-R1-known-legacy / unmarked navigation: a known tab is listed and attachable after a replayed cancel then an older extension's update to B", async () => {
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 1, url: RC_A })]);
	try {
		await deliverWire(bridge, back, { t: "detached", tabId: 1, reason: "canceled_by_user" });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B }) });
		await deliverHello(bridge, back, [tab({ tabId: 1, url: RC_B })], 1);
		expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([[targetId(1), RC_B]]);
		await expectFreshAttach(bridge, back, c, cc);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

// Causal for Fix-RC-R1. Predicted at H8: fails at the listing assertion. A live cancel refused the tab at A; the hello
// lists A again, so its tab list lifts nothing, and both counted updates are skipped. The updates carry no marker: the
// URL history alone shows the navigation away and back.
it("RC-R1-aba / A to B to A: a tab refused at A is listed and attachable after counted updates to B and back to A", async () => {
	const cancel: ReplayFrame = { t: "detached", tabId: 1, reason: "canceled_by_user" };
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 1, url: RC_A })], [cancel]);
	try {
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B }) });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_A }) });
		await deliverHello(bridge, back, [tab({ tabId: 1, url: RC_A })], 2);
		expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([[targetId(1), RC_A]]);
		await expectFreshAttach(bridge, back, c, cc);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

// Causal for Fix-RC-R1: with no URL from before the hello, only the marker shows the navigation. Predicted at H8: fails
// at the listing assertion. The hello creates tab 1, the replayed cancel refuses it, and the counted update is skipped.
it("RC-R1-new-marked / no-history marked navigation: a tab the hello creates is listed and attachable after a replayed cancel then a marked update", async () => {
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 2 })]);
	try {
		await deliverWire(bridge, back, { t: "detached", tabId: 1, reason: "canceled_by_user" });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B }), urlChanged: true });
		await deliverHello(bridge, back, [tab({ tabId: 2 }), tab({ tabId: 1, url: RC_B })], 1);
		expect(bridge.listTargets().map(target => [target.id, target.url])).toEqual([
			[targetId(2), "https://example.com/"],
			[targetId(1), RC_B],
		]);
		await expectFreshAttach(bridge, back, c, cc);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

// Guard (decision b8b279b1 corrects Choice B's condition 6): a title-only report is no navigation. Predicted to pass at
// H8 and after.
it("RC-R1-new-title / no-history title-only update: a tab the hello creates stays refused after a replayed cancel", async () => {
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 2 })]);
	try {
		await deliverWire(bridge, back, { t: "detached", tabId: 1, reason: "canceled_by_user" });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B, title: "Loading" }) });
		await deliverHello(bridge, back, [tab({ tabId: 2 }), tab({ tabId: 1, url: RC_B, title: "Loaded" })], 1);
		expect(bridge.listTargets().map(target => target.id)).toEqual([targetId(2)]);
		await expectUserCancelRefusal(bridge, back, c, cc, RC_B);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

// Peer-compatibility guard: an older extension's navigation of a tab the relay never knew stays refused, since neither a
// URL from before the hello nor a marker shows it. Predicted to pass at H8 and after. The relay cannot tell this report
// from RC-R1-new-title's; the table keeps it as its own row for the older sender.
it("RC-R1-new-unmarked / no-history unmarked navigation: an older extension's update keeps a tab the hello creates refused", async () => {
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 2 })]);
	try {
		await deliverWire(bridge, back, { t: "detached", tabId: 1, reason: "canceled_by_user" });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B }) });
		await deliverHello(bridge, back, [tab({ tabId: 2 }), tab({ tabId: 1, url: RC_B })], 1);
		expect(bridge.listTargets().map(target => target.id)).toEqual([targetId(2)]);
		await expectUserCancelRefusal(bridge, back, c, cc, RC_B);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

// Guard: a title-only update of a known tab is no navigation. Predicted to pass at H8 and after.
it("RC-R1-known-title / title-only update: a known tab stays refused after a replayed cancel", async () => {
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 1, url: RC_A })]);
	try {
		await deliverWire(bridge, back, { t: "detached", tabId: 1, reason: "canceled_by_user" });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_A, title: "Retitled" }) });
		await deliverHello(bridge, back, [tab({ tabId: 1, url: RC_A, title: "Retitled" })], 1);
		expect(bridge.listTargets()).toEqual([]);
		await expectUserCancelRefusal(bridge, back, c, cc, RC_A);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

// Guard: a cancel that comes after the navigation stands. Predicted to pass at H8 and after.
it("RC-R1-nav-before-cancel / navigation then cancel: the tab stays refused at B", async () => {
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 1, url: RC_A })]);
	try {
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B }), urlChanged: true });
		await deliverWire(bridge, back, { t: "detached", tabId: 1, reason: "canceled_by_user" });
		await deliverHello(bridge, back, [tab({ tabId: 1, url: RC_B })], 1);
		expect(bridge.listTargets()).toEqual([]);
		await expectUserCancelRefusal(bridge, back, c, cc, RC_B);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

// Guard: a counted removal fences every later report of the id in this browser run. Predicted to pass at H8 and after.
it("RC-R1-removed-fence / removal then marked update: the removed tab is never listed again", async () => {
	const { bridge, c, cc, back } = await rcR1Reconnect([tab({ tabId: 1, url: RC_A })]);
	try {
		await deliverWire(bridge, back, { t: "tabRemoved", tabId: 1 });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B }), urlChanged: true });
		await deliverHello(bridge, back, [tab({ tabId: 1, url: RC_B })], 2);
		expect(bridge.listTargets()).toEqual([]);
		const id = request(bridge, cc, "Target.attachToTarget", { targetId: targetId(1), flatten: true });
		await flush();
		expect(back.pending("attach")).toEqual([]);
		expectCommandError(c, id, `No target with id ${targetId(1)}`);
		// A later live report of the id does not bring the tab back either.
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, url: RC_B }), urlChanged: true });
		expect(bridge.listTargets()).toEqual([]);
	} finally {
		bridge.extClosed(back);
		await flush();
	}
});

/** Table 4B's prefix: grouping on; instance "chrome" (run-1) lists tab 1 in group `groupId`, and a worker claims it. */
async function rcR2Claimed(bridge: RelayBridge, ext: FakeExtSocket, groupId: number): Promise<void> {
	await connectInstanceEach(bridge, ext, "chrome", [tab({ tabId: 1, groupId })], [], "run-1");
	await flush();
	// The tab worker's claim (`/cdp?claim=`).
	bridge.cdpConnected(new FakeCdpSocket(), targetId(1));
	await flush();
}

/** Chrome answers the claim's group request with relay group 501, and the extension reports the tab in it. */
async function rcR2Grouped(bridge: RelayBridge, ext: FakeExtSocket): Promise<void> {
	const groups = ext.pending("group");
	expect(groups.map(rpc => rpc.tabIds)).toEqual([[1]]);
	await answerCapturedRpc(bridge, ext, groups[0]!, { ok: true, result: { grouped: { "1": 501 } } });
	await deliverWire(bridge, ext, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: 501 }) });
}

// Causal for Fix-RC-R2. Predicted at H8: fails at the first assertion. Replaying the ungrouped update reconciles
// grouping at once (bridge.ts:2499) and sends group([1]), though the final report puts the tab in user group B (88).
// browser-relay-extension-groups.test.ts runs the same schedule's requests through the actual extension handler.
it("RC-R2-replay-group / intermediate ungrouped update: replay sends no group or ungroup before the final user group", async () => {
	const bridge = new RelayBridge({ group: RC_GROUP });
	const ext = new FakeExtSocket();
	let back: FakeExtSocket | undefined;
	try {
		await rcR2Claimed(bridge, ext, 77);
		back = await reconnectSocket(bridge, ext);
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: -1 }) });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: 88 }) });
		await deliverHello(bridge, back, [tab({ tabId: 1, groupId: 77 })], 0);
		expect(back.rpcs("group").filter(rpc => rpc.tabIds.includes(1))).toEqual([]);
		expect(back.rpcs("ungroup").filter(rpc => rpc.tabIds.includes(1))).toEqual([]);
	} finally {
		if (back) bridge.extClosed(back);
		bridge.extClosed(ext);
		await flush();
	}
});

// Causal for Fix-RC-R2. Predicted at H8: fails at the first assertion. The replayed detach reconciles grouping at once
// (bridge.ts:2426) and sends group([1]); the replay starts with that detach, so no upsert can send it first.
// browser-relay-extension-groups.test.ts runs the same schedule's requests through the actual extension handler.
it("RC-R2-replay-detach / detach first: a replayed detach sends no group before the final user group", async () => {
	const bridge = new RelayBridge({ group: RC_GROUP });
	const ext = new FakeExtSocket();
	const back = new FakeExtSocket();
	try {
		await rcR2Claimed(bridge, ext, -1);
		await rcR2Grouped(bridge, ext);
		// The replacement socket's hello comes before the relay hears the first socket close.
		bridge.extConnected(back);
		await flush();
		await deliverWire(bridge, back, { t: "detached", tabId: 1, reason: "target_closed" });
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: 88 }) });
		await deliverHello(bridge, back, [tab({ tabId: 1, groupId: -1 })], 0);
		expect(back.rpcs("group").filter(rpc => rpc.tabIds.includes(1))).toEqual([]);
		expect(back.rpcs("ungroup").filter(rpc => rpc.tabIds.includes(1))).toEqual([]);
	} finally {
		bridge.extClosed(back);
		bridge.extClosed(ext);
		await flush();
	}
});

// Causal for Fix-RC-R2, a forced schedule: a second hello on the same socket. Predicted at H8: fails at the first
// assertion. The hello retires the restricted target, but its final pass only groups (bridge.ts:2630-2634).
it("RC-R2-snapshot-ungroup / restricted snapshot: a same-socket hello ungroups the relay-grouped tab once, and its repeat sends no second ungroup", async () => {
	const bridge = new RelayBridge({ group: RC_GROUP });
	const ext = new FakeExtSocket();
	try {
		await rcR2Claimed(bridge, ext, -1);
		await rcR2Grouped(bridge, ext);
		const restricted = [tab({ tabId: 1, url: "chrome://settings/", groupId: 501 })];
		await deliverHello(bridge, ext, restricted, 0);
		expect(ext.rpcs("ungroup").map(rpc => rpc.tabIds)).toEqual([[1]]);
		expect(bridge.listTargets()).toEqual([]);
		await ackEach(bridge, ext, "ungroup");
		await deliverHello(bridge, ext, restricted, 0);
		expect(ext.rpcs("ungroup").map(rpc => rpc.tabIds)).toEqual([[1]]);
		expect(ext.rpcs("group").map(rpc => rpc.tabIds)).toEqual([[1]]);
	} finally {
		bridge.extClosed(ext);
		await flush();
	}
});

// Guard: an opt-out the user made through live reports survives replay. Predicted to pass at H8 and after.
it("RC-R2-optout-retained / prior opt-out: replaying a final ungrouped report sends no regroup", async () => {
	const bridge = new RelayBridge({ group: RC_GROUP });
	const ext = new FakeExtSocket();
	let back: FakeExtSocket | undefined;
	try {
		await rcR2Claimed(bridge, ext, -1);
		await rcR2Grouped(bridge, ext);
		// The user drags the tab from the relay group into their own group B.
		await deliverWire(bridge, ext, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: 88 }) });
		back = await reconnectSocket(bridge, ext);
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: -1 }) });
		await deliverHello(bridge, back, [tab({ tabId: 1, groupId: 88 })], 0);
		expect(back.rpcs("group").filter(rpc => rpc.tabIds.includes(1))).toEqual([]);
	} finally {
		if (back) bridge.extClosed(back);
		bridge.extClosed(ext);
		await flush();
	}
});

// Positive guard: with no opt-out, a final ungrouped report regroups the claimed tab once. Predicted to pass at H8 and
// after: at H8 the request goes out during replay, after Fix-RC-R2 from the hello's final pass.
it("RC-R2-final-ungrouped-positive / final ungrouped report: one group request goes out for the claimed tab", async () => {
	const bridge = new RelayBridge({ group: RC_GROUP });
	const ext = new FakeExtSocket();
	let back: FakeExtSocket | undefined;
	try {
		await rcR2Claimed(bridge, ext, 77);
		back = await reconnectSocket(bridge, ext);
		await deliverWire(bridge, back, { t: "tabUpdated", tab: tab({ tabId: 1, groupId: -1 }) });
		await deliverHello(bridge, back, [tab({ tabId: 1, groupId: 77 })], 0);
		expect(back.rpcs("group").map(rpc => rpc.tabIds)).toEqual([[1]]);
		await ackEach(bridge, back, "group", { grouped: { "1": 601 } });
	} finally {
		if (back) bridge.extClosed(back);
		bridge.extClosed(ext);
		await flush();
	}
});
