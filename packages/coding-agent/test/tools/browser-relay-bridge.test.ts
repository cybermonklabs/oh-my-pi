import { describe, expect, it, jest } from "bun:test";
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
	send(text: string): void {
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
	ack(bridge, ext, "attach");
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
		function enableDiscoveryAndAutoAttach(bridge: RelayBridge, connId: number): number[] {
			const discoverId = ++msgSeq;
			const autoAttachId = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: discoverId, method: "Target.setDiscoverTargets", params: { discover: true } }),
			);
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id: autoAttachId,
					method: "Target.setAutoAttach",
					params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
				}),
			);
			return [discoverId, autoAttachId];
		}

		function hello(tabs: TabSnapshot[], attachedTabIds: number[] = [], browserSession = "run-1"): string {
			return JSON.stringify({
				t: "hello",
				instanceId: "chrome",
				browserSession,
				userAgent: "test",
				browserVersion: "Chrome/151.0.0.0",
				discardedTabsProtocol: 1,
				tabs,
				attachedTabIds,
			} satisfies ExtToRelayMessage);
		}

		function notices(cdp: FakeCdpSocket, method: string): Array<Record<string, unknown>> {
			return cdp.messages.filter(message => message.method === method);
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

		async function deliverFrame(bridge: RelayBridge, ext: FakeExtSocket, frame: ExtToRelayMessage): Promise<void> {
			bridge.extMessage(ext, JSON.stringify(frame));
			await flush();
		}

		it.each([
			"E1 root, Runtime and child recipients",
			"E2 user cancellation",
			"E2 relay detach echo",
			"E3 counted creation and discovery-only catch-up",
			"E4 replayed update",
			"E5 superseded activation",
			"E6 explicit removal recipients",
			"E7 adopted-socket ping",
			"E8 discovery knowledge is not session ownership",
			"E9 create reply preserves newer metadata",
			"E9 attach refusal",
			"E9 group and ungroup replies",
			"E9 other pending callers",
		] as const)("retained extension state reaches its intended recipients across hello (%s)", async row => {
			const bridge = new RelayBridge(
				row === "E9 group and ungroup replies" ? { group: { title: "omp", color: "cyan" } } : {},
			);
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 1, url: "https://example.com/current", title: "Current" });
			const pageTarget = pageId(1, "chrome/run-1");
			const tabTarget = `TAB${instanceCode("chrome/run-1")}.1`;
			connectInstance(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			bridge.cdpMessage(
				dConn,
				JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
			);
			await flush();

			switch (row) {
				case "E1 root, Runtime and child recipients": {
					const first = await attachPage(bridge, ext, d, dConn, 1, "chrome/run-1");
					const disabled = await attachPage(bridge, ext, d, dConn, 1, "chrome/run-1");
					bridge.cdpMessage(
						dConn,
						JSON.stringify({ id: ++msgSeq, sessionId: disabled, method: "Runtime.disable" }),
					);
					await flush();
					bridge.cdpMessage(
						dConn,
						JSON.stringify({
							id: ++msgSeq,
							sessionId: first,
							method: "Target.setAutoAttach",
							params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
						}),
					);
					await flush();
					const arm = ext.pending("send").find(rpc => rpc.method === "Target.setAutoAttach");
					if (!arm) throw new Error("page auto-attach started no RPC");
					await answerCapturedRpc(bridge, ext, arm, { ok: true, result: {} });
					bridge.extClosed(ext);
					await flush();
					const back = new FakeExtSocket();
					bridge.extConnected(back);
					const frames: ExtToRelayMessage[] = [
						{ t: "cdpEvent", tabId: 1, method: "Page.loadEventFired", params: { timestamp: 1 } },
						{
							t: "cdpEvent",
							tabId: 1,
							method: "Runtime.executionContextCreated",
							params: { context: { id: 17 } },
						},
						{
							t: "cdpEvent",
							tabId: 1,
							method: "Target.attachedToTarget",
							params: { sessionId: "inventory-child", targetInfo: { targetId: "frame", type: "iframe" } },
						},
						{
							t: "cdpEvent",
							tabId: 1,
							sessionId: "inventory-child",
							method: "Page.frameNavigated",
							params: { frame: { id: "frame" } },
						},
					];
					for (const frame of frames) await deliverFrame(bridge, back, frame);
					bridge.extMessage(back, hello([current], [1]));
					await flush();
					expect(notices(d, "Page.loadEventFired").map(message => message.sessionId)).toEqual([
						first,
						disabled,
					]);
					expect(notices(d, "Runtime.executionContextCreated").map(message => message.sessionId)).toEqual([
						first,
					]);
					await deliverFrame(bridge, back, frames[1]!);
					expect(notices(d, "Runtime.executionContextCreated")).toHaveLength(1);
					expect(notices(d, "Page.frameNavigated")).toMatchObject([{ sessionId: "inventory-child" }]);
					expect(
						notices(d, "Target.attachedToTarget").filter(message => {
							const params = message.params;
							return (
								params !== null &&
								typeof params === "object" &&
								"sessionId" in params &&
								params.sessionId === "inventory-child"
							);
						}),
					).toMatchObject([{ sessionId: first }]);
					const command = ++msgSeq;
					bridge.cdpMessage(
						dConn,
						JSON.stringify({ id: command, sessionId: "inventory-child", method: "Page.enable" }),
					);
					await flush();
					const send = back.pending("send").find(rpc => rpc.sessionId === "inventory-child");
					if (!send) throw new Error("retained child could not route a command");
					await answerCapturedRpc(bridge, back, send, { ok: true, result: {} });
					expect(d.messages.find(message => message.id === command)).toEqual({
						id: command,
						sessionId: "inventory-child",
						result: {},
					});
					break;
				}
				case "E2 user cancellation":
				case "E2 relay detach echo": {
					const sessionId = await attachPage(bridge, ext, d, dConn, 1, "chrome/run-1");
					bridge.cdpMessage(
						dConn,
						JSON.stringify({
							id: ++msgSeq,
							sessionId,
							method: "Target.setAutoAttach",
							params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
						}),
					);
					await flush();
					const arm = ext.pending("send").find(rpc => rpc.method === "Target.setAutoAttach");
					if (!arm) throw new Error("page auto-attach started no RPC");
					await answerCapturedRpc(bridge, ext, arm, { ok: true, result: {} });
					await deliverFrame(bridge, ext, {
						t: "cdpEvent",
						tabId: 1,
						method: "Target.attachedToTarget",
						params: {
							sessionId: "inventory-detach-child",
							targetInfo: { targetId: "detach-frame", type: "iframe" },
						},
					});
					const cancelled = row === "E2 user cancellation";
					const frame: ExtToRelayMessage = {
						t: "detached",
						tabId: 1,
						reason: cancelled ? "canceled_by_user" : "target_closed",
						relayInitiated: !cancelled,
					};
					let adopted = ext;
					if (cancelled) {
						bridge.extClosed(ext);
						await flush();
						adopted = new FakeExtSocket();
						bridge.extConnected(adopted);
						await deliverFrame(bridge, adopted, frame);
					} else {
						const release = ++msgSeq;
						bridge.cdpMessage(
							dConn,
							JSON.stringify({ id: release, method: "Target.detachFromTarget", params: { sessionId } }),
						);
						await flush();
						const detach = adopted.pending("detach")[0];
						if (!detach) throw new Error("last-session release started no detach");
						await deliverFrame(bridge, adopted, frame);
						await answerCapturedRpc(bridge, adopted, detach, { ok: true, result: {} });
						expect(d.messages.filter(message => message.id === release)).toEqual([{ id: release, result: {} }]);
					}
					bridge.extMessage(adopted, hello([current], cancelled ? [1] : []));
					await flush();
					if (cancelled) {
						expect(notices(d, "OMP.debuggerDetached")).toMatchObject([
							{ sessionId, params: { reason: "canceled_by_user" } },
						]);
						expect(targetNotices(d, pageTarget, "Target.detachedFromTarget")).toHaveLength(1);
						expect(notices(d, "Target.detachedFromTarget")).toHaveLength(2);
						expect(notices(d, "Target.detachedFromTarget")).toContainEqual({
							method: "Target.detachedFromTarget",
							sessionId,
							params: { sessionId: "inventory-detach-child" },
						});
						expect(notices(d, "Target.targetDestroyed")).toHaveLength(2);
						expect(bridge.listTargets()).toEqual([]);
						const command = ++msgSeq;
						bridge.cdpMessage(
							dConn,
							JSON.stringify({ id: command, method: "Target.attachToTarget", params: { targetId: pageTarget } }),
						);
						await flush();
						expectOneErrorReply(d, command);
						expect(adopted.rpcs("attach")).toEqual([]);
					} else {
						expect(notices(d, "OMP.debuggerDetached")).toEqual([]);
						expect(notices(d, "Target.targetDestroyed")).toEqual([]);
						expect(notices(d, "Target.detachedFromTarget")).toHaveLength(2);
						expect(notices(d, "Target.targetCreated")).toHaveLength(2);
						const readopted = await attachPage(bridge, adopted, d, dConn, 1, "chrome/run-1");
						expect(readopted).not.toBe(sessionId);
						await expectReplacementPageUsable(bridge, adopted, d, dConn, readopted, 1);
					}
					break;
				}
				case "E3 counted creation and discovery-only catch-up": {
					bridge.extClosed(ext);
					await flush();
					const c = new FakeCdpSocket();
					const cConn = bridge.cdpConnected(c);
					bridge.cdpMessage(
						cConn,
						JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
					);
					await flush();
					const created = tab({ tabId: 2, url: "https://example.com/created", title: "Created" });
					const back = new FakeExtSocket();
					bridge.extConnected(back);
					await deliverFrame(bridge, back, { t: "tabCreated", tab: created });
					await deliverFrame(bridge, back, {
						t: "hello",
						instanceId: "chrome",
						browserSession: "run-1",
						userAgent: "test",
						browserVersion: "Chrome/151.0.0.0",
						discardedTabsProtocol: 1,
						tabs: [current, created],
						attachedTabIds: [],
						tabEventsBeforeSnapshot: 1,
					});
					// Discovery-only C needs creation even though no client requests an attachment.
					expect(targetNotices(c, tabTarget, "Target.targetCreated")).toHaveLength(1);
					for (const client of [d, c]) {
						for (const targetId of [
							tabTarget,
							pageTarget,
							`TAB${instanceCode("chrome/run-1")}.2`,
							pageId(2, "chrome/run-1"),
						]) {
							expect(targetNotices(client, targetId, "Target.targetCreated")).toHaveLength(1);
						}
						expect(notices(client, "Target.attachedToTarget")).toEqual([]);
					}
					expect(back.rpcs("attach")).toEqual([]);
					break;
				}
				case "E4 replayed update": {
					const observer = new FakeCdpSocket();
					bridge.cdpConnected(observer);
					bridge.extClosed(ext);
					await flush();
					const final = tab({ tabId: 1, url: "https://example.com/final", title: "Final" });
					const back = new FakeExtSocket();
					bridge.extConnected(back);
					await deliverFrame(bridge, back, { t: "tabUpdated", tab: final });
					bridge.extMessage(back, hello([current]));
					await flush();
					for (const targetId of [tabTarget, pageTarget]) {
						expect(targetNotices(d, targetId, "Target.targetInfoChanged")).toMatchObject([
							{ params: { targetInfo: { targetId, url: final.url, title: final.title } } },
						]);
					}
					expect(notices(d, "Target.targetInfoChanged")).toHaveLength(2);
					expect(notices(d, "Target.targetCreated")).toHaveLength(2);
					expect(observer.messages).toEqual([]);
					expect(bridge.listTargets()).toContainEqual(
						expect.objectContaining({ id: pageTarget, url: final.url, title: final.title }),
					);
					break;
				}
				case "E5 superseded activation": {
					const edge = new FakeExtSocket();
					connectInstance(bridge, edge, "edge", [tab({ tabId: 1, active: true })]);
					await flush();
					bridge.extClosed(ext);
					await flush();
					const back = new FakeExtSocket();
					bridge.extConnected(back);
					await deliverFrame(bridge, back, { t: "tabUpdated", tab: { ...current, active: true } });
					const final = { ...current, url: "https://example.com/newer", title: "Newer" };
					await deliverFrame(bridge, back, {
						t: "hello",
						instanceId: "chrome",
						browserSession: "run-1",
						userAgent: "test",
						browserVersion: "Chrome/151.0.0.0",
						discardedTabsProtocol: 1,
						tabs: [final],
						attachedTabIds: [],
						tabEventsBeforeSnapshot: 1,
					});
					expect(bridge.listTargets()).toContainEqual(
						expect.objectContaining({ id: pageTarget, url: final.url, title: final.title, active: "false" }),
					);
					const command = ++msgSeq;
					bridge.cdpMessage(
						dConn,
						JSON.stringify({ id: command, method: "Target.createTarget", params: { url: "about:blank" } }),
					);
					await flush();
					const create = edge.pending("createTab")[0];
					if (!create) throw new Error("superseded activation stole default-browser selection");
					await answerCapturedRpc(bridge, edge, create, { ok: true, result: { tab: tab({ tabId: 9 }) } });
					expect(back.rpcs("createTab")).toEqual([]);
					expect(d.messages.find(message => message.id === command)).toEqual({
						id: command,
						result: { targetId: pageId(9, "edge") },
					});
					break;
				}
				case "E6 explicit removal recipients": {
					const holder = new FakeCdpSocket();
					const holderConn = bridge.cdpConnected(holder);
					const sessionId = await attachPage(bridge, ext, holder, holderConn, 1, "chrome/run-1");
					await deliverFrame(bridge, ext, { t: "tabRemoved", tabId: 1 });
					expect(notices(d, "Target.targetDestroyed")).toHaveLength(2);
					expect(notices(d, "Target.detachedFromTarget")).toEqual([]);
					expect(notices(holder, "Target.detachedFromTarget")).toMatchObject([{ params: { sessionId } }]);
					expect(notices(holder, "Target.targetDestroyed")).toEqual([]);
					await deliverFrame(bridge, ext, { t: "tabUpdated", tab: current });
					expect(bridge.listTargets()).toEqual([]);
					expect(notices(d, "Target.targetCreated")).toHaveLength(2);
					break;
				}
				case "E7 adopted-socket ping": {
					const back = new FakeExtSocket();
					bridge.extConnected(back);
					await deliverFrame(bridge, back, { t: "ping" });
					expect(back.messages).toEqual([]);
					bridge.extMessage(back, hello([current]));
					await flush();
					await deliverFrame(bridge, ext, { t: "ping" });
					await deliverFrame(bridge, back, { t: "ping" });
					expect(ext.messages.filter(message => message.t === "pong")).toEqual([]);
					expect(back.messages.filter(message => message.t === "pong")).toEqual([{ t: "pong" }]);
					expect(bridge.listTargets().map(target => target.id)).toEqual([pageTarget]);
					break;
				}
				case "E8 discovery knowledge is not session ownership": {
					const c = new FakeCdpSocket();
					const cConn = bridge.cdpConnected(c);
					const sessionId = await attachPage(bridge, ext, c, cConn, 1, "chrome/run-1");
					bridge.extClosed(ext);
					await flush();
					bridge.cdpMessage(
						cConn,
						JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
					);
					await flush();
					const back = new FakeExtSocket();
					connectInstance(bridge, back, "chrome", [current], [1], "run-1");
					await flush();
					expect(notices(c, "Target.targetCreated")).toHaveLength(2);
					expect(notices(d, "Target.targetCreated")).toHaveLength(2);
					expect(c.attachedSessions()).toEqual([sessionId]);
					await expectReplacementPageUsable(bridge, back, c, cConn, sessionId, 1);
					expect(back.rpcs("attach")).toEqual([]);
					break;
				}
				case "E9 create reply preserves newer metadata": {
					const command = ++msgSeq;
					bridge.cdpMessage(
						dConn,
						JSON.stringify({ id: command, method: "Target.createTarget", params: { url: "about:blank" } }),
					);
					await flush();
					const create = ext.pending("createTab")[0];
					if (!create) throw new Error("create command started no RPC");
					const final = tab({ tabId: 2, url: "https://example.com/navigated", title: "Navigated" });
					await deliverFrame(bridge, ext, { t: "tabCreated", tab: final });
					bridge.extMessage(ext, hello([current, final]));
					await flush();
					await answerCapturedRpc(bridge, ext, create, {
						ok: true,
						result: { tab: tab({ tabId: 2, url: "about:blank", title: "" }) },
					});
					expect(d.messages.filter(message => message.id === command)).toEqual([
						{ id: command, result: { targetId: pageId(2, "chrome/run-1") } },
					]);
					expect(bridge.listTargets()).toContainEqual(
						expect.objectContaining({ id: pageId(2, "chrome/run-1"), url: final.url, title: final.title }),
					);
					expect(targetNotices(d, pageId(2, "chrome/run-1"), "Target.targetCreated")).toHaveLength(1);
					break;
				}
				case "E9 attach refusal": {
					const command = ++msgSeq;
					bridge.cdpMessage(
						dConn,
						JSON.stringify({ id: command, method: "Target.attachToTarget", params: { targetId: pageTarget } }),
					);
					await flush();
					const attach = ext.pending("attach")[0];
					if (!attach) throw new Error("explicit attach started no RPC");
					await answerCapturedRpc(bridge, ext, attach, { ok: false, error: "Host access is restricted by policy." });
					expectOneErrorReply(d, command);
					expect(d.attachedSessions()).toEqual([]);
					expect(bridge.listTargets()).toEqual([]);
					const final = { ...current, url: "https://example.com/retry" };
					bridge.extMessage(ext, hello([final]));
					await flush();
					const sessionId = await attachPage(bridge, ext, d, dConn, 1, "chrome/run-1");
					await expectReplacementPageUsable(bridge, ext, d, dConn, sessionId, 1);
					expect(bridge.listTargets().map(target => target.url)).toEqual([final.url]);
					break;
				}
				case "E9 group and ungroup replies": {
					const worker = bridge.cdpConnected(new FakeCdpSocket(), pageTarget);
					await flush();
					const group = ext.pending("group")[0];
					if (!group) throw new Error("claim started no grouping RPC");
					bridge.cdpClosed(worker);
					await flush();
					await answerCapturedRpc(bridge, ext, group, { ok: true, result: { grouped: { "1": 42 } } });
					const ungroup = ext.pending("ungroup")[0];
					if (!ungroup) throw new Error("departed claim did not undo its late grouping");
					expect(ungroup.tabIds).toEqual([1]);
					await answerCapturedRpc(bridge, ext, ungroup, { ok: true, result: {} });
					bridge.extMessage(ext, hello([current]));
					await flush();
					expect(ext.rpcs("group")).toHaveLength(1);
					expect(bridge.listTargets().map(target => target.id)).toEqual([pageTarget]);
					expect(notices(d, "Target.targetDestroyed")).toEqual([]);
					break;
				}
				case "E9 other pending callers": {
					const sessionId = await attachPage(bridge, ext, d, dConn, 1, "chrome/run-1");
					await deliverFrame(bridge, ext, {
						t: "hello",
						instanceId: "chrome",
						browserSession: "run-1",
						userAgent: "test",
						browserVersion: "Chrome/151.0.0.0",
						discardedTabsProtocol: 1,
						downloadsProtocol: 1,
						tabs: [current],
						attachedTabIds: [1],
					});
					const other = new FakeCdpSocket();
					bridge.cdpConnected(other);
					const sendCommand = ++msgSeq;
					bridge.cdpMessage(dConn, JSON.stringify({ id: sendCommand, sessionId, method: "Page.enable" }));
					await flush();
					const send = ext.pending("send")[0];
					if (!send) throw new Error("page command started no RPC");
					await answerCapturedRpc(bridge, ext, send, { ok: false, error: "page command refused" });
					expectOneErrorReply(d, sendCommand);
					const downloadCommand = ++msgSeq;
					bridge.cdpMessage(
						dConn,
						JSON.stringify({
							id: downloadCommand,
							sessionId,
							method: "OMP.downloadPath",
							params: { guid: "pending" },
						}),
					);
					await flush();
					const download = ext.pending("findDownload")[0];
					if (!download) throw new Error("download command started no RPC");
					await answerCapturedRpc(bridge, ext, download, {
						ok: true,
						result: { filename: "/downloads/incomplete", state: "in_progress" },
					});
					expectOneErrorReply(d, downloadCommand);
					for (const [method, op] of [
						["Target.activateTarget", "activateTab"],
						["Target.closeTarget", "removeTab"],
					] as const) {
						const command = ++msgSeq;
						bridge.cdpMessage(dConn, JSON.stringify({ id: command, method, params: { targetId: pageTarget } }));
						await flush();
						const rpc = ext.pending(op)[0];
						if (!rpc) throw new Error(`${method} started no RPC`);
						await answerCapturedRpc(bridge, ext, rpc, { ok: false, error: "Chrome refused the command" });
						expectOneErrorReply(d, command);
					}
					const release = ++msgSeq;
					bridge.cdpMessage(
						dConn,
						JSON.stringify({ id: release, method: "Target.detachFromTarget", params: { sessionId } }),
					);
					await flush();
					const detach = ext.pending("detach")[0];
					if (!detach) throw new Error("last-session release started no detach");
					await deliverFrame(bridge, ext, {
						t: "detached",
						tabId: 1,
						reason: "target_closed",
						relayInitiated: true,
					});
					await answerCapturedRpc(bridge, ext, detach, { ok: true, result: {} });
					expect(d.messages.filter(message => message.id === release)).toEqual([{ id: release, result: {} }]);
					expect(bridge.listTargets().map(target => target.id)).toEqual([pageTarget]);
					expect(notices(d, "Target.targetDestroyed")).toEqual([]);
					expect(other.messages).toEqual([]);
					break;
				}
			}
		});

		// F3 — Source prediction: extClosed clears the settled attachment, so the next hello's
		// wasAttached guard misses retained demand. Assert the reattach before answering any RPC.
		it("restores a retained page attachment and its wanted switches after close-first reconnect", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2 });
			connectInstance(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
			);
			await flush();
			const sessionId = await attachPage(bridge, ext, cdp, connId, 2, "chrome/run-1");
			await setSwitch(bridge, ext, connId, sessionId, FOCUS, true);
			await setSwitch(bridge, ext, connId, sessionId, CHOOSER, true);
			expect(ext.pending("attach")).toEqual([]);
			expect(ext.pending("send")).toEqual([]);
			const created = notices(cdp, "Target.targetCreated");
			const attached = notices(cdp, "Target.attachedToTarget");
			const sessions = cdp.attachedSessions();
			const settledAt = cdp.messages.length;
			bridge.extClosed(ext);
			await flush();
			const back = new FakeExtSocket();
			connectInstance(bridge, back, "chrome", [current], [], "run-1");
			await flush();
			const reattaches = back.pending("attach");
			expect(reattaches).toHaveLength(1);
			expect(reattaches[0]).toMatchObject({ tabId: 2 });
			await answerCapturedRpc(bridge, back, reattaches[0]!, { ok: true, result: {} });
			expect(switchSends(back, FOCUS)).toEqual([true]);
			expect(switchSends(back, CHOOSER)).toEqual([true]);
			for (const rpc of back.pending("send")) {
				await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
			}
			await expectReplacementPageUsable(bridge, back, cdp, connId, sessionId);
			expect(back.rpcs("attach")).toEqual(reattaches);
			expect(cdp.attachedSessions()).toEqual(sessions);
			expect(notices(cdp, "Target.targetCreated")).toEqual(created);
			expect(notices(cdp, "Target.attachedToTarget")).toEqual(attached);
			expectNoRetirementSince(cdp, settledAt);
			expect(back.rpcs("detach")).toEqual([]);
			expect(back.rpcs("removeTab")).toEqual([]);
		});

		// F4 — The snapshot changes registry metadata silently at S. No update frame replays;
		// the first missing effect is the informed client's final tab/page change pair.
		it("updates informed targets from a reconnect snapshot without replayed updates", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const current = tab({ tabId: 2, url: "https://example.com/before", title: "Before" });
			connectInstance(bridge, ext, "chrome", [current], [], "run-1");
			await flush();
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			bridge.cdpMessage(
				dConn,
				JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
			);
			await flush();
			const sessionId = await attachPage(bridge, ext, d, dConn, 2, "chrome/run-1");
			const created = notices(d, "Target.targetCreated");
			const attached = notices(d, "Target.attachedToTarget");
			const sessions = d.attachedSessions();
			const settledAt = d.messages.length;
			bridge.extClosed(ext);
			await flush();
			const final = tab({ tabId: 2, url: "https://example.com/after", title: "After" });
			const back = new FakeExtSocket();
			connectInstance(bridge, back, "chrome", [final], [2], "run-1");
			await flush();
			expect(notices(d, "Target.targetInfoChanged")).toHaveLength(2);
			for (const targetId of [`TAB${instanceCode("chrome/run-1")}.2`, pageId(2, "chrome/run-1")]) {
				expect(targetNotices(d, targetId, "Target.targetInfoChanged")).toMatchObject([
					{ params: { targetInfo: { targetId, url: final.url, title: final.title, attached: true } } },
				]);
			}
			expect(bridge.listTargets().map(target => [target.id, target.url, target.title])).toEqual([
				[pageId(2, "chrome/run-1"), final.url, final.title],
			]);
			expect(notices(d, "Target.targetCreated")).toEqual(created);
			expect(notices(d, "Target.attachedToTarget")).toEqual(attached);
			expect(d.attachedSessions()).toEqual(sessions);
			expectNoRetirementSince(d, settledAt);
			await expectReplacementPageUsable(bridge, back, d, dConn, sessionId);
			expect(back.rpcs("attach")).toEqual([]);
			expect(back.rpcs("detach")).toEqual([]);
			expect(back.rpcs("removeTab")).toEqual([]);
		});

		it.each([
			{ recovery: "tabUpdated", lifetime: "named" },
			{ recovery: "hello", lifetime: "named" },
			{ recovery: "tabUpdated", lifetime: "sessionless" },
			{ recovery: "hello", lifetime: "sessionless" },
		] as const)(
			"keeps explicit removal authority when a counted hello supersedes the removal event ($recovery, $lifetime)",
			async ({ recovery, lifetime }) => {
				const bridge = new RelayBridge({});
				const ext = new FakeExtSocket();
				const browserSession = lifetime === "named" ? "run-1" : undefined;
				const namespace = browserSession ? `chrome/${browserSession}` : "chrome";
				const current = tab({ tabId: 2, url: "https://example.com/removed", title: "Removed" });
				connectInstance(bridge, ext, "chrome", [current], [], browserSession);
				await flush();
				const cdp = new FakeCdpSocket();
				const connId = bridge.cdpConnected(cdp);
				enableDiscoveryAndAutoAttach(bridge, connId);
				for (const rpc of ext.pending("attach")) {
					await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
				}
				const sessionId = await attachPage(bridge, ext, cdp, connId, 2, namespace);
				const created = notices(cdp, "Target.targetCreated");
				const attached = notices(cdp, "Target.attachedToTarget");
				bridge.extClosed(ext);
				await flush();
				const back = new FakeExtSocket();
				bridge.extConnected(back);
				const params = { frame: { id: "before-counted-removal", url: current.url } };
				await deliverFrame(bridge, back, { t: "cdpEvent", tabId: 2, method: "Page.frameNavigated", params });
				await deliverFrame(bridge, back, { t: "tabRemoved", tabId: 2 });
				// connectInstance sends an immediate uncounted hello; this adoption must count the buffered removal.
				const countedHello: Extract<ExtToRelayMessage, { t: "hello" }> = {
					t: "hello",
					instanceId: "chrome",
					browserSession,
					userAgent: "test",
					browserVersion: "Chrome/151.0.0.0",
					discardedTabsProtocol: 1,
					tabs: [],
					attachedTabIds: [],
					tabEventsBeforeSnapshot: 1,
				};
				await deliverFrame(bridge, back, countedHello);
				const delivered = notices(cdp, "Page.frameNavigated");
				expect(delivered).toEqual([{ method: "Page.frameNavigated", params, sessionId }]);
				const retired = [
					...notices(cdp, "Target.detachedFromTarget"),
					...notices(cdp, "Target.targetDestroyed"),
				];
				expect(notices(cdp, "Target.detachedFromTarget")).toHaveLength(2);
				expect(notices(cdp, "Target.targetDestroyed")).toHaveLength(2);
				for (const message of retired) {
					expect(cdp.messages.indexOf(delivered[0]!)).toBeLessThan(cdp.messages.indexOf(message));
				}
				expect(bridge.listTargets()).toEqual([]);
				expect(back.rpcs("attach")).toEqual([]);
				const staleHello: Extract<ExtToRelayMessage, { t: "hello" }> = {
					...countedHello,
					tabs: [current],
					attachedTabIds: [2],
					tabEventsBeforeSnapshot: 0,
				};
				if (recovery === "tabUpdated") {
					await deliverFrame(bridge, back, { t: "tabUpdated", tab: current });
				} else {
					await deliverFrame(bridge, back, staleHello);
				}
				// Drain a control's erroneous resurrection before the intended absence assertion.
				for (const op of ["attach", "send", "detach", "removeTab"] as const) {
					for (const rpc of back.pending(op)) {
						await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
					}
				}
				// F5's first causal failure at S is resurrection, after correct delivery and omission retirement.
				expect(bridge.listTargets()).toEqual([]);
				expect(notices(cdp, "Target.targetCreated")).toEqual(created);
				expect(notices(cdp, "Target.attachedToTarget")).toEqual(attached);
				expect(back.rpcs("attach")).toEqual([]);
				// Repeating a correct-looking hello on the same socket must not clear removal authority.
				await deliverFrame(bridge, back, staleHello);
				for (const op of ["attach", "send", "detach", "removeTab"] as const) {
					for (const rpc of back.pending(op)) {
						await answerCapturedRpc(bridge, back, rpc, { ok: true, result: {} });
					}
				}
				expect(bridge.listTargets()).toEqual([]);
				expect(notices(cdp, "Target.targetCreated")).toEqual(created);
				expect(back.rpcs("attach")).toEqual([]);
				if (browserSession) {
					const sameRun = new FakeExtSocket();
					connectInstance(bridge, sameRun, "chrome", [current], [2], browserSession);
					await flush();
					for (const op of ["attach", "send", "detach", "removeTab"] as const) {
						for (const rpc of sameRun.pending(op)) {
							await answerCapturedRpc(bridge, sameRun, rpc, { ok: true, result: {} });
						}
					}
					expect(bridge.listTargets()).toEqual([]);
					expect(notices(cdp, "Target.targetCreated")).toEqual(created);
					expect(sameRun.rpcs("attach")).toEqual([]);
				}
				// Named removals end with the browser run; sessionless removals end with the socket.
				const fresh = new FakeExtSocket();
				const nextRun = browserSession ? "run-2" : undefined;
				const nextNamespace = nextRun ? `chrome/${nextRun}` : "chrome";
				connectInstance(bridge, fresh, "chrome", [current], [], nextRun);
				await flush();
				const freshAttach = fresh.pending("attach");
				expect(freshAttach).toHaveLength(1);
				await answerCapturedRpc(bridge, fresh, freshAttach[0]!, { ok: true, result: {} });
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({ id: pageId(2, nextNamespace), url: current.url, title: current.title }),
				);
				const freshCreated = targetNotices(cdp, pageId(2, nextNamespace), "Target.targetCreated");
				expect(freshCreated).toHaveLength(browserSession ? 1 : 2);
				expect(targetNotices(cdp, `TAB${instanceCode(nextNamespace)}.2`, "Target.attachedToTarget")).toHaveLength(
					browserSession ? 1 : 2,
				);
			},
		);

		// F6 — The pre-create-answer removal guard has already passed. Only public removal
		// during the attachment await invalidates the final target-id reply.
		it("errors once when a created tab is removed while its attachment answer is pending", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			connectInstance(bridge, ext, "chrome", [baseline], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			enableDiscoveryAndAutoAttach(bridge, connId);
			for (const rpc of ext.pending("attach")) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			const heldSession = await attachPage(bridge, ext, cdp, connId, 1, "chrome/run-1");
			const unrelatedAttached = targetNotices(cdp, pageId(1, "chrome/run-1"), "Target.attachedToTarget");
			const command = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id: command,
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
			const attaches = ext.pending("attach").filter(rpc => rpc.tabId === 2);
			expect(attaches).toHaveLength(1);
			const attach = attaches[0]!;
			expect(cdp.messages.some(message => message.id === command)).toBeFalse();
			await deliverFrame(bridge, ext, { t: "tabRemoved", tabId: 2 });
			const retiredAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, attach, { ok: true, result: {} });
			for (const op of ["attach", "detach", "removeTab"] as const) {
				for (const rpc of ext.pending(op)) {
					await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
				}
			}
			expectOneErrorReply(cdp, command);
			expect(cdp.messages.find(message => message.id === command)).not.toHaveProperty("result.targetId");
			expect(bridge.listTargets().map(target => target.id)).toEqual([pageId(1, "chrome/run-1")]);
			expect(targetNotices(cdp, pageId(2, "chrome/run-1"), "Target.attachedToTarget")).toEqual([]);
			expect(targetNotices(cdp, `TAB${instanceCode("chrome/run-1")}.2`, "Target.attachedToTarget")).toEqual([]);
			expect(targetNotices(cdp, pageId(2, "chrome/run-1"), "Target.targetCreated")).toHaveLength(1);
			expectNoRetirementSince(cdp, retiredAt);
			expect(targetNotices(cdp, pageId(1, "chrome/run-1"), "Target.attachedToTarget")).toEqual(unrelatedAttached);
			expect(ext.rpcs("detach")).toEqual([]);
			expect(ext.rpcs("removeTab")).toEqual([]);
			expect(ext.rpcs("attach").filter(rpc => rpc.tabId === 2)).toEqual([attach]);
			await expectReplacementPageUsable(bridge, ext, cdp, connId, heldSession, 1);
			expectOneErrorReply(cdp, command);
		});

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
			connectInstance(bridge, ext, "chrome", [current], [], "run-1");
			connectInstance(bridge, edge, "edge", [other]);
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			enableDiscoveryAndAutoAttach(bridge, dConn);
			ack(bridge, ext, "attach");
			ack(bridge, edge, "attach");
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

			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			const commands = enableDiscoveryAndAutoAttach(bridge, cConn);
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
			connectInstance(bridge, reconnected, "chrome", [current], [], "run-1");
			ack(bridge, reconnected, "attach");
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
			bridge.extMessage(reconnected, hello([current], [1]));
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
			const f = new FakeCdpSocket();
			const fConn = bridge.cdpConnected(f);
			enableDiscoveryAndAutoAttach(bridge, fConn);
			await flush();
			expect(targetNotices(f, tabTarget, "Target.targetCreated")).toHaveLength(1);
			expect(targetNotices(f, pageTarget, "Target.targetCreated")).toHaveLength(1);
			expect(targetNotices(f, tabTarget, "Target.attachedToTarget")).toHaveLength(1);
			bridge.extMessage(reconnected, hello([current], [1]));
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
			connectInstance(bridge, ext, "chrome", [current], [], "run-1");
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			enableDiscoveryAndAutoAttach(bridge, dConn);
			ack(bridge, ext, "attach");
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			const dSessions = d.attachedSessions();
			bridge.extClosed(ext);
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			expect(notices(c, "Target.targetCreated")).toEqual([]);
			expect(notices(c, "Target.attachedToTarget")).toEqual([]);
			const reconnected = new FakeExtSocket();
			connectInstance(bridge, reconnected, "chrome", [current], [1], "run-1");
			await flush();
			for (const client of [d, c]) {
				expect(notices(client, "Target.targetCreated")).toHaveLength(2);
				expect(targetNotices(client, tabTarget, "Target.attachedToTarget")).toHaveLength(1);
			}
			expect(d.attachedSessions()).toEqual(dSessions);
			bridge.extMessage(reconnected, JSON.stringify({ t: "detached", tabId: 1, reason: "canceled_by_user" }));
			expect(bridge.listTargets()).toEqual([]);
			const restored = tab({ tabId: 1, url: "https://example.com/restored" });
			bridge.extMessage(reconnected, JSON.stringify({ t: "tabUpdated", tab: restored }));
			ack(bridge, reconnected, "attach");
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
			connectInstance(bridge, ext, "chrome", [old], [], "run-1");
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			enableDiscoveryAndAutoAttach(bridge, dConn);
			ack(bridge, ext, "attach");
			await flush();
			expect(targetNotices(d, oldTab, "Target.attachedToTarget")).toHaveLength(1);
			expect(ext.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			const commands = enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			for (const id of commands) expect(c.messages.find(message => message.id === id)).toEqual({ id, result: {} });
			expect(notices(c, "Target.targetCreated")).toEqual([]);
			expect(notices(c, "Target.attachedToTarget")).toEqual([]);

			const reconnected = new FakeExtSocket();
			const fresh = tab({ tabId: 1, url: "https://example.com/new-run" });
			connectInstance(bridge, reconnected, "chrome", [fresh], [], "run-2");
			ack(bridge, reconnected, "attach");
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
			connectInstance(bridge, ext, "chrome", [snapshot], [], "run-1");
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			enableDiscoveryAndAutoAttach(bridge, dConn);
			ack(bridge, ext, "attach");
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			expect(notices(c, "Target.targetCreated")).toEqual([]);
			const reconnected = new FakeExtSocket();
			bridge.extConnected(reconnected);
			bridge.extMessage(reconnected, JSON.stringify({ t: "tabUpdated", tab: final }));
			// Uncounted hello: this update must replay after the older snapshot.
			bridge.extMessage(reconnected, hello([snapshot], [1]));
			ack(bridge, reconnected, "attach");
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
			connectInstance(bridge, ext, "chrome", [current], [], "run-1");
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			enableDiscoveryAndAutoAttach(bridge, dConn);
			ack(bridge, ext, "attach");
			await flush();
			const pageSession = await attachPage(bridge, ext, d, dConn, 1, "chrome/run-1");
			expect(ext.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			const reconnected = new FakeExtSocket();
			bridge.extConnected(reconnected);
			const params = { frame: { id: "last-frame", url: "https://example.com/before-removal" } };
			bridge.extMessage(
				reconnected,
				JSON.stringify({ t: "cdpEvent", tabId: 1, method: "Page.frameNavigated", params }),
			);
			bridge.extMessage(reconnected, JSON.stringify({ t: "tabRemoved", tabId: 1 }));
			bridge.extMessage(reconnected, hello([current], [1]));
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
			connectInstance(bridge, ext, "chrome", snapshots, [], "run-1");
			const d = new FakeCdpSocket();
			const dConn = bridge.cdpConnected(d);
			enableDiscoveryAndAutoAttach(bridge, dConn);
			ack(bridge, ext, "attach");
			await flush();
			bridge.extMessage(ext, JSON.stringify({ t: "detached", tabId: 2, reason: "canceled_by_user" }));
			expect(ext.pending("attach")).toEqual([]);
			bridge.extClosed(ext);
			const incompatible = new FakeExtSocket();
			bridge.extConnected(incompatible);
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
			bridge.extClosed(incompatible);
			const c = new FakeCdpSocket();
			const cConn = bridge.cdpConnected(c);
			const commands = enableDiscoveryAndAutoAttach(bridge, cConn);
			await flush();
			for (const id of commands) expect(c.messages.find(message => message.id === id)).toEqual({ id, result: {} });
			expect(notices(c, "Target.targetCreated")).toEqual([]);
			expect(notices(c, "Target.attachedToTarget")).toEqual([]);
			const reconnected = new FakeExtSocket();
			connectInstance(bridge, reconnected, "chrome", snapshots, [], "run-1");
			ack(bridge, reconnected, "attach");
			const unsupportedReconnect = new FakeExtSocket();
			bridge.extConnected(unsupportedReconnect);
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
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: pageCommandId, sessionId: pageSession, method: "Page.enable" }),
			);
			await flush();
			expect(ext.pending("send")).toMatchObject([{ tabId: 2, method: "Page.enable" }]);
			expect(ext.pending("send")).toHaveLength(1);
			ack(bridge, ext, "send");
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
				connectInstance(bridge, ext, "chrome", [baseline], [], "run-1");
				const cdp = new FakeCdpSocket();
				const connId = bridge.cdpConnected(cdp);
				const commands = enableDiscoveryAndAutoAttach(bridge, connId);
				ack(bridge, ext, "attach");
				await flush();
				expect(ext.pending("attach")).toEqual([]);
				for (const id of commands)
					expect(cdp.messages.find(message => message.id === id)).toEqual({ id, result: {} });
				expect(cdp.attachedSessions()).toHaveLength(1);

				bridge.extMessage(
					ext,
					JSON.stringify({ t: "tabCreated", tab: tab({ tabId: 2, url: "https://example.com/live" }) }),
				);
				const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
				if (!oldAttach) throw new Error("live tab creation started no attach");
				// Same adopted socket and browser run, no explicit removal and no answer for A.
				bridge.extMessage(ext, hello([baseline], [1]));
				await flush();
				expect(bridge.listTargets().map(target => target.id)).toEqual([pageId(1, "chrome/run-1")]);
				const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
				if (recovery === "tabUpdated") {
					bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
				} else {
					bridge.extMessage(ext, hello([baseline, replacement], [1]));
				}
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
			connectInstance(bridge, ext, "chrome", [baseline, tab({ tabId: 2 })], [], "run-1");
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const commands = enableDiscoveryAndAutoAttach(bridge, connId);
			const firstAttach = ext.pending("attach").find(rpc => rpc.tabId === 1);
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!firstAttach || !oldAttach) throw new Error("initial auto-attach did not request both tabs");
			ext.markAcked(firstAttach.id);
			bridge.extMessage(ext, JSON.stringify({ t: "rpcResult", id: firstAttach.id, ok: true, result: {} }));
			await flush();
			expect(ext.pending("attach").map(rpc => rpc.id)).toEqual([oldAttach.id]);
			expect(cdp.messages.find(message => message.id === commands[1])).toBeUndefined();
			bridge.extMessage(ext, hello([baseline], [1]));
			await flush();
			expect(bridge.listTargets().map(target => target.id)).toEqual([pageId(1, "chrome/run-1")]);
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await completeReplacementBeforeOldAttach(bridge, ext, cdp, connId, oldAttach, replacement, false);
			for (const id of commands) expect(cdp.messages.find(message => message.id === id)).toEqual({ id, result: {} });
		});

		async function answerCapturedRpc(
			bridge: RelayBridge,
			ext: FakeExtSocket,
			rpc: { id: number },
			reply: { ok: boolean; result?: unknown; error?: string },
		): Promise<void> {
			ext.markAcked(rpc.id);
			bridge.extMessage(ext, JSON.stringify({ t: "rpcResult", id: rpc.id, ...reply } satisfies ExtToRelayMessage));
			await flush();
		}

		function requestPageSession(bridge: RelayBridge, connId: number, kind: "page" | "tab" = "page"): number {
			const id = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({
					id,
					method: "Target.attachToTarget",
					params: {
						targetId: kind === "page" ? pageId(2, "chrome/run-1") : `TAB${instanceCode("chrome/run-1")}.2`,
						flatten: true,
					},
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
			const replacements = ext.pending("attach").filter(rpc => rpc.tabId === 2 && rpc.id !== oldAttach?.id);
			expect(replacements).toHaveLength(1);
			const attach = replacements[0]!;
			await answerCapturedRpc(bridge, ext, attach, { ok: true, result: {} });
			const sessionId = cdp.sessionFor(id);
			if (!sessionId) throw new Error("replacement attach produced no page session");
			return { attach, sessionId };
		}

		function expectOneErrorReply(cdp: FakeCdpSocket, id: number): void {
			const replies = cdp.messages.filter(message => message.id === id);
			expect(replies).toHaveLength(1);
			expect(replies[0]).toMatchObject({
				id,
				error: { code: expect.any(Number), message: expect.any(String) },
			});
			expect("result" in replies[0]!).toBeFalse();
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

		async function expectReplacementPageUsable(
			bridge: RelayBridge,
			ext: FakeExtSocket,
			cdp: FakeCdpSocket,
			connId: number,
			sessionId: string,
			tabId = 2,
		): Promise<void> {
			const id = ++msgSeq;
			bridge.cdpMessage(connId, JSON.stringify({ id, sessionId, method: "Page.enable" }));
			await flush();
			const sends = ext.pending("send").filter(rpc => rpc.tabId === tabId && rpc.method === "Page.enable");
			expect(sends).toHaveLength(1);
			await answerCapturedRpc(bridge, ext, sends[0]!, { ok: true, result: {} });
			expect(cdp.messages.find(message => message.id === id)).toEqual({ id, sessionId, result: {} });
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
			connectInstance(bridge, ext, "chrome", [baseline, original], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			enableDiscoveryAndAutoAttach(bridge, connId);
			for (const rpc of ext.pending("attach")) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			await attachPage(bridge, ext, cdp, connId, 2, "chrome/run-1");
			expect(ext.pending("attach")).toEqual([]);
			bridge.extMessage(ext, hello([baseline, original], [1]));
			await flush();
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!oldAttach) throw new Error("hello did not start the session holder's reattach");
			bridge.extMessage(ext, hello([baseline], [1]));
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
			await expectReplacementPageUsable(bridge, ext, cdp, connId, b.sessionId);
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
			connectInstance(bridge, ext, "chrome", [baseline, original], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const commands = enableDiscoveryAndAutoAttach(bridge, connId);
			const firstAttach = ext.pending("attach").find(rpc => rpc.tabId === 1);
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!firstAttach || !oldAttach) throw new Error("initial auto-attach did not request both tabs");
			await answerCapturedRpc(bridge, ext, firstAttach, { ok: true, result: {} });
			bridge.extMessage(ext, hello([baseline], [1]));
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
			await expectReplacementPageUsable(bridge, ext, cdp, connId, pageSession);
		});

		// B13 2c — B has completed before A. Its page still holds the debugger, but the
		// explicitly released tab session no longer suppresses A's obsolete session emission.
		it("does not recreate a released replacement tab session when an obsolete initial attach completes", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			const original = tab({ tabId: 2, url: "https://example.com/original", title: "Original" });
			connectInstance(bridge, ext, "chrome", [baseline, original], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const commands = enableDiscoveryAndAutoAttach(bridge, connId);
			const firstAttach = ext.pending("attach").find(rpc => rpc.tabId === 1);
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!firstAttach || !oldAttach) throw new Error("initial auto-attach did not request both tabs");
			await answerCapturedRpc(bridge, ext, firstAttach, { ok: true, result: {} });
			bridge.extMessage(ext, hello([baseline], [1]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement", title: "Replacement" });
			await deliverFrame(bridge, ext, { t: "tabUpdated", tab: replacement });
			const b = await attachReplacementPageBeforeOldResult(bridge, ext, cdp, connId, oldAttach);
			const tabTarget = `TAB${instanceCode("chrome/run-1")}.2`;
			const attached = targetNotices(cdp, tabTarget, "Target.attachedToTarget");
			expect(attached).toHaveLength(1);
			expect(attached[0]).toMatchObject({
				params: { targetInfo: { targetId: tabTarget, url: replacement.url, title: replacement.title } },
			});
			const params = attached[0]!.params;
			if (!params || typeof params !== "object" || !("sessionId" in params) || typeof params.sessionId !== "string") {
				throw new Error("replacement tab attachment produced no session");
			}
			const tabSession = params.sessionId;
			const release = ++msgSeq;
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: release, method: "Target.detachFromTarget", params: { sessionId: tabSession } }),
			);
			await flush();
			const unexpectedDetaches = ext.pending("detach");
			for (const rpc of unexpectedDetaches) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			expect(unexpectedDetaches).toEqual([]);
			expect(cdp.messages.filter(message => message.id === release)).toEqual([{ id: release, result: {} }]);
			expect(targetNotices(cdp, tabTarget, "Target.detachedFromTarget")).toMatchObject([
				{ params: { sessionId: tabSession } },
			]);
			expect(targetNotices(cdp, pageId(2, "chrome/run-1"), "Target.detachedFromTarget")).toEqual([]);
			const pageAttached = targetNotices(cdp, pageId(2, "chrome/run-1"), "Target.attachedToTarget");
			const settledAt = cdp.messages.length;
			// A settles in its own drained frame, after the tab release and while B's page remains held.
			await answerCapturedRpc(bridge, ext, oldAttach, { ok: true, result: {} });
			for (const op of ["attach", "detach", "removeTab"] as const) {
				for (const rpc of ext.pending(op)) {
					await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
				}
			}
			expect(targetNotices(cdp, tabTarget, "Target.attachedToTarget")).toEqual(attached);
			expect(targetNotices(cdp, pageId(2, "chrome/run-1"), "Target.attachedToTarget")).toEqual(pageAttached);
			expectNoRetirementSince(cdp, settledAt);
			for (const id of commands) {
				expect(cdp.messages.filter(message => message.id === id)).toEqual([{ id, result: {} }]);
			}
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({ id: pageId(2, "chrome/run-1"), url: replacement.url, title: replacement.title }),
			);
			expect(ext.rpcs("attach").filter(rpc => rpc.tabId === 2)).toEqual([oldAttach, b.attach]);
			expect(ext.rpcs("detach")).toEqual([]);
			expect(ext.rpcs("removeTab")).toEqual([]);
			await expectReplacementPageUsable(bridge, ext, cdp, connId, b.sessionId);
		});

		// B13 — Injected-wire prediction at 7e5490dd: explicit attach captures the old object
		// before bridge.ts:1528, then :1540-1543 mints a session with its obsolete metadata.
		// B succeeds before A on the same adopted socket. First expected failure: original A
		// replies successfully instead of returning one truthful error for the replaced object.
		it.each(["page", "tab"] as const)(
			"rejects an obsolete explicit attach without minting a stale replacement session (%s target)",
			async kind => {
				const bridge = new RelayBridge({});
				const ext = new FakeExtSocket();
				const baseline = tab({ tabId: 1 });
				connectInstance(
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
				bridge.cdpMessage(
					connId,
					JSON.stringify({ id: ++msgSeq, method: "Target.setDiscoverTargets", params: { discover: true } }),
				);
				await flush();
				const originalCommand = requestPageSession(bridge, connId, kind);
				const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
				if (!oldAttach) throw new Error("explicit attach started no RPC");
				bridge.extMessage(ext, hello([baseline]));
				await flush();
				const replacement = tab({ tabId: 2, url: "https://example.com/replacement", title: "Replacement" });
				bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
				await flush();
				const b = await attachReplacementPageBeforeOldResult(bridge, ext, cdp, connId, oldAttach);
				if (kind === "tab") {
					const replacementCommand = requestPageSession(bridge, connId, kind);
					await flush();
					expect(cdp.sessionFor(replacementCommand)).not.toBeUndefined();
				}
				const sessions = cdp.attachedSessions();
				const attached = targetNotices(cdp, pageId(2, "chrome/run-1"), "Target.attachedToTarget");
				expect(attached).toHaveLength(1);
				expect(attached[0]).toMatchObject({ params: { targetInfo: { url: replacement.url } } });
				expect(attached[0]).toMatchObject({ params: { targetInfo: { title: replacement.title } } });
				const targetId = kind === "page" ? pageId(2, "chrome/run-1") : `TAB${instanceCode("chrome/run-1")}.2`;
				const kindAttached = targetNotices(cdp, targetId, "Target.attachedToTarget");
				expect(kindAttached).toHaveLength(1);
				expect(kindAttached[0]).toMatchObject({
					params: { targetInfo: { targetId, type: kind, url: replacement.url, title: replacement.title } },
				});
				const settledAt = cdp.messages.length;
				await answerCapturedRpc(bridge, ext, oldAttach, { ok: true, result: {} });
				for (const op of ["attach", "detach", "removeTab"] as const) {
					for (const rpc of ext.pending(op)) {
						await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
					}
				}
				expectOneErrorReply(cdp, originalCommand);
				expect(cdp.attachedSessions()).toEqual(sessions);
				expect(targetNotices(cdp, pageId(2, "chrome/run-1"), "Target.attachedToTarget")).toEqual(attached);
				expect(targetNotices(cdp, targetId, "Target.attachedToTarget")).toEqual(kindAttached);
				expectNoRetirementSince(cdp, settledAt);
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({
						id: pageId(2, "chrome/run-1"),
						url: replacement.url,
					}),
				);
				expect(bridge.listTargets()).toContainEqual(
					expect.objectContaining({ id: pageId(2, "chrome/run-1"), title: replacement.title }),
				);
				expect(ext.rpcs("detach")).toEqual([]);
				expect(ext.rpcs("removeTab")).toEqual([]);
				await expectReplacementPageUsable(bridge, ext, cdp, connId, b.sessionId);
			},
		);

		// B13 — Injected-wire prediction at 7e5490dd: a valid createTab answer starts A;
		// bridge.ts:1599-1603 later uses old A's refusal to close by the replacement's shared key.
		// First expected failure: an extension removeTab RPC for B. The original create command
		// must still return one error, not a stale target id or an unanswered command.
		it("does not close a replacement when a create command's original attach is refused", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			connectInstance(bridge, ext, "chrome", [baseline], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			enableDiscoveryAndAutoAttach(bridge, connId);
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
			const create = ext.pending("createTab")[0];
			if (!create) throw new Error("create command started no createTab RPC");
			await answerCapturedRpc(bridge, ext, create, {
				ok: true,
				result: { tab: tab({ tabId: 2, url: "https://example.com/created" }) },
			});
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!oldAttach) throw new Error("create result started no attach RPC");
			bridge.extMessage(ext, hello([baseline], [1]));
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
			expectOneErrorReply(cdp, originalCommand);
			expectNoRetirementSince(cdp, settledAt);
			expect(cdp.attachedSessions()).toEqual(sessions);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({
					id: pageId(2, "chrome/run-1"),
					url: replacement.url,
				}),
			);
			expect(ext.rpcs("detach").filter(rpc => rpc.tabId === 2)).toEqual([]);
			await expectReplacementPageUsable(bridge, ext, cdp, connId, b.sessionId);
		});

		// B13 — Injected-wire prediction at 7e5490dd: explicit A waits behind old tab.detaching
		// at bridge.ts:2228. Omission/restoration replaces that object during the await.
		// First expected failure: settling the old detach issues an obsolete extra attach RPC.
		// A pre-await guard alone cannot prevent it; A must instead receive one error reply.
		it("rejects an obsolete attach after its old detach wait without issuing another attach", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			connectInstance(bridge, ext, "chrome", [baseline, tab({ tabId: 2 })], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const oldSession = await attachPage(bridge, ext, cdp, connId, 2, "chrome/run-1");
			bridge.cdpMessage(
				connId,
				JSON.stringify({ id: ++msgSeq, method: "Target.detachFromTarget", params: { sessionId: oldSession } }),
			);
			const oldDetach = ext.pending("detach").find(rpc => rpc.tabId === 2);
			if (!oldDetach) throw new Error("releasing the old session started no detach");
			const originalCommand = requestPageSession(bridge, connId);
			await flush();
			expect(ext.pending("attach")).toEqual([]);
			expect(cdp.messages.some(message => message.id === originalCommand)).toBeFalse();
			bridge.extMessage(ext, hello([baseline]));
			await flush();
			const replacement = tab({ tabId: 2, url: "https://example.com/replacement" });
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: replacement }));
			await flush();
			const b = await attachReplacementPageBeforeOldResult(bridge, ext, cdp, connId);
			const attaches = ext.rpcs("attach");
			const sessions = cdp.attachedSessions();
			const settledAt = cdp.messages.length;
			await answerCapturedRpc(bridge, ext, oldDetach, { ok: true, result: {} });
			// An uncorrected entry path starts another RPC. Answer it individually so A cannot hang.
			for (const rpc of ext.pending("attach").filter(rpc => rpc.tabId === 2)) {
				await answerCapturedRpc(bridge, ext, rpc, { ok: true, result: {} });
			}
			expect(ext.rpcs("attach")).toEqual(attaches);
			expectOneErrorReply(cdp, originalCommand);
			expect(cdp.attachedSessions()).toEqual(sessions);
			expectNoRetirementSince(cdp, settledAt);
			expect(ext.rpcs("detach").map(rpc => rpc.id)).toEqual([oldDetach.id]);
			expect(bridge.listTargets()).toContainEqual(
				expect.objectContaining({
					id: pageId(2, "chrome/run-1"),
					url: replacement.url,
				}),
			);
			await expectReplacementPageUsable(bridge, ext, cdp, connId, b.sessionId);
		});

		// B13 — Injected-wire prediction at 7e5490dd: discard cancels A's waiter (:1849-1852),
		// revival joins that canceled attempt with retry enabled (:2234-2236). After replacement,
		// A's failure runs the old retry at :2266-2268 before the helper's continuation guard.
		// First expected failure: a third attach RPC for tab 2, despite B already owning sessions.
		it("does not retry an obsolete revived tab after its canceled attach fails", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			connectInstance(bridge, ext, "chrome", [baseline], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			enableDiscoveryAndAutoAttach(bridge, connId);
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
			bridge.extMessage(ext, hello([baseline], [1]));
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
			await expectReplacementPageUsable(bridge, ext, cdp, connId, b.sessionId);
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
			connectInstance(bridge, ext, "chrome", [baseline, original], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
			const originalCommand = requestPageSession(bridge, connId);
			const oldAttach = ext.pending("attach").find(rpc => rpc.tabId === 2);
			if (!oldAttach) throw new Error("original explicit attach started no RPC");
			bridge.extMessage(ext, JSON.stringify({ t: "tabUpdated", tab: { ...original, discarded: true } }));
			await flush();
			expectOneErrorReply(cdp, originalCommand);
			bridge.extMessage(ext, hello([baseline]));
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
			expectOneErrorReply(cdp, originalCommand);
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
			await expectReplacementPageUsable(bridge, ext, cdp, connId, pageSession);
		});

		// B13 — Injected-wire prediction at 7e5490dd: releasing the final page session starts
		// a focus reset and makes bridge.ts:2106 await its switch transition. Omission/restoration
		// can install and attach B during that wait. First expected failure: :2107 then sends
		// the old detach despite B's current holder. Same-object detach serialization is unchanged.
		it("does not send an old detach after a held switch reset when a replacement has a session", async () => {
			const bridge = new RelayBridge({});
			const ext = new FakeExtSocket();
			const baseline = tab({ tabId: 1 });
			connectInstance(bridge, ext, "chrome", [baseline, tab({ tabId: 2 })], [], "run-1");
			await flush();
			const cdp = new FakeCdpSocket();
			const connId = bridge.cdpConnected(cdp);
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
			bridge.extMessage(ext, hello([baseline]));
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
			await expectReplacementPageUsable(bridge, ext, cdp, connId, b.sessionId);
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
