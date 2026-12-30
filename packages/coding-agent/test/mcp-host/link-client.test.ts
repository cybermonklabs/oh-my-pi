import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	callTool,
	connectToServer,
	disconnectServer,
	type HostedMCPConnection,
	listTools,
	MCPConnectionTimeoutError,
	type MCPConnectOptions,
	subscribeToResources,
	unsubscribeFromResources,
} from "@oh-my-pi/pi-coding-agent/mcp/client";
import { MCPTransportError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import { encodeHostError } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { HostLink } from "@oh-my-pi/pi-coding-agent/mcp/link";
import { type MCPElicitRequest, MCPMeta } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import type { MCPElicitHandler, MCPToolDefinition } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { rejectionOf } from "../helpers/rejection";
import {
	FakeHost,
	type FakeTunnel,
	type Message,
	metaOf,
	paramsOf,
	REMOTE_SPEC,
	selectInnerDiscoveryDeadlineFirst,
	settled,
} from "./link-fake-host";

const TIMEOUT_ENV = "OMP_MCP_TIMEOUT_MS";
const ROOTS = [{ uri: "file:///work/project", name: "project" }];
const DISCOVER = {
	resultType: "complete",
	supportedVersions: ["2026-07-28"],
	capabilities: { tools: { listChanged: true }, resources: { subscribe: true } },
	instructions: "Use wisely.",
	_meta: { [MCPMeta.serverInfo]: { name: "fixture-server", version: "3.1.0" } },
};

describe("modern MCP client operations", () => {
	let host: FakeHost;
	let connections: HostedMCPConnection[];
	let savedTimeout: string | undefined;

	beforeEach(() => {
		host = new FakeHost();
		connections = [];
		savedTimeout = Bun.env[TIMEOUT_ENV];
		delete Bun.env[TIMEOUT_ENV];
		// Discovery is answered and list-change streams are acknowledged as the
		// host would; resource streams are left to each test.
		host.answer = (message, tunnel) => {
			if (message.method === "server/discover") {
				queueMicrotask(() => tunnel.push({ id: message.id, result: DISCOVER }));
			} else if (message.method === "subscriptions/listen" && !isResourceListen(message)) {
				queueMicrotask(() => tunnel.acknowledge(message));
			}
		};
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		for (const connection of connections) await disconnectServer(connection);
		if (savedTimeout === undefined) delete Bun.env[TIMEOUT_ENV];
		else Bun.env[TIMEOUT_ENV] = savedTimeout;
	});

	function isResourceListen(message: Message): boolean {
		return paramsOf({ params: paramsOf(message).notifications }).resourceSubscriptions !== undefined;
	}

	async function connect(options?: MCPConnectOptions): Promise<HostedMCPConnection> {
		const connection = await connectToServer(
			"fixture",
			{ type: "http", url: "https://mcp.example.test/mcp" },
			{ access: host, roots: () => ROOTS, ...options },
		);
		connections.push(connection);
		return connection;
	}

	/** The next resource stream the session opens on `tunnel`. */
	async function nextResourceListen(tunnel: FakeTunnel): Promise<Message> {
		for (;;) {
			const listen = await tunnel.next("subscriptions/listen");
			if (isResourceListen(listen)) return listen;
		}
	}

	/** Subscribe `uris` and acknowledge the resource stream it opens; returns that stream's request. */
	async function watch(connection: HostedMCPConnection, uris: string[], tunnel = host.tunnel): Promise<Message> {
		const watching = subscribeToResources(connection, uris);
		const listen = await nextResourceListen(tunnel);
		tunnel.acknowledge(listen);
		await watching;
		return listen;
	}

	const resourceListens = (tunnel: FakeTunnel) =>
		tunnel.sent.filter(message => message.method === "subscriptions/listen").filter(isResourceListen);
	const resources = (listen: Message) => paramsOf(listen).notifications;
	const toolsListed = (...names: string[]) => names.map(name => ({ name, inputSchema: { type: "object" } }));

	/** Call `name`, answer the first round with `first` and the retry with an empty result; returns both requests. */
	async function inputRound(connection: HostedMCPConnection, name: string, first: Message) {
		const tunnel = host.tunnel;
		const calling = callTool(connection, name, { depth: 2 });
		const request = await tunnel.next("tools/call");
		tunnel.push({ id: request.id, result: { resultType: "input_required", ...first } });
		const retry = await tunnel.next("tools/call");
		tunnel.push({ id: retry.id, result: { resultType: "complete", content: [{ type: "text", text: "done" }] } });
		expect({ ...(await calling) } as Message).toEqual({
			resultType: "complete",
			content: [{ type: "text", text: "done" }],
		});
		return { first: request, retry };
	}

	it("discovers the server from the host's store and opens the list-change stream", async () => {
		const connection = await connect();
		const tunnel = host.tunnel;

		expect(metaOf(await tunnel.next("server/discover"))["omp/cache"]).toBe("stale-ok");
		expect(paramsOf(await tunnel.next("subscriptions/listen")).notifications).toEqual({
			toolsListChanged: true,
			promptsListChanged: true,
			resourcesListChanged: true,
		});
		expect(connection.serverInfo).toEqual({ name: "fixture-server", version: "3.1.0", title: undefined });
		expect(connection.capabilities).toEqual(DISCOVER.capabilities);
		expect(connection.instructions).toBe("Use wisely.");
	});

	it("turns tool-only availability into real discovery before an ordinary client invokes a tool", async () => {
		const seed: MCPToolDefinition[] = [{ name: "ping", inputSchema: { type: "object" } }];
		const resolve = host.resolve.bind(host);
		host.resolve = async spec => (spec.cacheOnly ? { seed } : resolve(spec));
		const connection = await connect({ cacheOnly: true, catalogKey: "fixture-config" });
		expect(await listTools(connection)).toEqual(seed);
		expect(connection.catalogState).toBe("seed");
		expect(connection.capabilities).toEqual({});
		expect(host.tunnels).toEqual([]);
		const calling = callTool(connection, "ping", { value: "first" });
		const tunnel = await host.attached(1);
		const list = await tunnel.next("tools/list");
		expect(tunnel.sent.filter(message => message.method === "tools/call")).toEqual([]);
		tunnel.push({ id: list.id, result: { tools: toolsListed("ping", "fresh") } });
		const request = await tunnel.next("tools/call");
		tunnel.push({ id: request.id, result: { content: [{ type: "text", text: "verified" }] } });
		expect(await calling).toMatchObject({ content: [{ type: "text", text: "verified" }] });
		expect((await listTools(connection)).map(tool => tool.name)).toEqual(["ping", "fresh"]);
		expect(connection.catalogState).toBe("discovered");
		expect(connection.instructions).toBe("Use wisely.");
		expect(tunnel.sent.filter(message => message.method === "tools/call")).toHaveLength(1);
	});

	it("delivers stream notifications to the owner as the server sent them, keeping acknowledgements to itself", async () => {
		const seen: { method: string; params: unknown }[] = [];
		await connect({ onNotification: (method, params) => seen.push({ method, params }) });
		const tunnel = host.tunnel;
		const listen = await tunnel.next("subscriptions/listen");

		tunnel.push({
			method: "notifications/tools/list_changed",
			params: { _meta: { [MCPMeta.subscriptionId]: listen.id } },
		});
		// A server-custom method rides the same stream; the stream tag is not the server's.
		tunnel.push({
			method: "notifications/custom/event",
			params: { n: 42, _meta: { [MCPMeta.subscriptionId]: listen.id, trace: "t-1" } },
		});

		expect(seen).toEqual([
			{ method: "notifications/tools/list_changed", params: {} },
			{ method: "notifications/custom/event", params: { n: 42, _meta: { trace: "t-1" } } },
		]);
	});

	// An empty cursor still names a next page.
	it.each(["page-2", ""])(
		"lists every page behind cursor %p with the stale-ok hint and memoizes the result",
		async cursor => {
			const connection = await connect();
			const tunnel = host.tunnel;

			const listing = listTools(connection);
			const first = await tunnel.next("tools/list");
			tunnel.push({ id: first.id, result: { tools: toolsListed("a"), nextCursor: cursor } });
			const second = await tunnel.next("tools/list");
			tunnel.push({ id: second.id, result: { tools: toolsListed("b") } });

			expect((await listing).map(tool => tool.name)).toEqual(["a", "b"]);
			expect("cursor" in paramsOf(first)).toBe(false);
			expect(paramsOf(second).cursor).toBe(cursor);
			expect(metaOf(second)["omp/cache"]).toBe("stale-ok");
			expect(await listTools(connection)).toBe(await listing);
			expect(tunnel.sent.filter(message => message.method === "tools/list")).toHaveLength(2);
		},
	);

	it("answers a roots/list input request and retries with the server's state", async () => {
		const { first, retry } = await inputRound(await connect(), "needs_roots", {
			inputRequests: { "ask-1": { method: "roots/list" } },
			requestState: "opaque-state",
		});

		expect(paramsOf(first).inputResponses).toBeUndefined();
		expect(paramsOf(first).requestState).toBeUndefined();
		expect(retry.id).not.toBe(first.id);
		expect(paramsOf(retry)).toMatchObject({
			name: "needs_roots",
			arguments: { depth: 2 },
			inputResponses: { "ask-1": { roots: ROOTS } },
			requestState: "opaque-state",
		});
	});

	it("retries without state when the server sent none, answering whatever key the server gave the request", async () => {
		const { retry } = await inputRound(await connect(), "needs_roots", {
			inputRequests: { ["__proto__"]: { method: "roots/list" } },
		});

		expect("requestState" in paramsOf(retry)).toBe(false);
		const responses = paramsOf({ params: paramsOf(retry).inputResponses });
		expect(Object.hasOwn(responses, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(responses, "__proto__")?.value).toEqual({ roots: ROOTS });
	});

	it("refuses input requests other than roots/list", async () => {
		const connection = await connect();
		const tunnel = host.tunnel;

		const calling = rejectionOf(callTool(connection, "ask_user"));
		const first = await tunnel.next("tools/call");
		tunnel.push({
			id: first.id,
			result: { resultType: "input_required", inputRequests: { q: { method: "elicitation/create", params: {} } } },
		});

		expect(String(await calling)).toContain('unsupported input "elicitation/create"');
		expect(tunnel.sent.filter(message => message.method === "tools/call")).toHaveLength(1);
		// Without a way to ask the user the call declares no elicitation, so the server was not allowed to ask.
		expect(metaOf(first)[MCPMeta.clientCapabilities]).toEqual({ roots: {} });
	});

	it("declares form elicitation on a call that can ask the user and retries with their answer", async () => {
		const connection = await connect();
		const tunnel = host.tunnel;
		const asked: MCPElicitRequest[] = [];
		const elicit: MCPElicitHandler = async (_server, request) => {
			asked.push(request);
			return { action: "accept", content: { approve: true } };
		};

		const calling = callTool(connection, "delete_branch", { name: "old" }, { elicit });
		const first = await tunnel.next("tools/call");
		const schema: MCPElicitRequest["requestedSchema"] = {
			type: "object",
			properties: { approve: { type: "boolean" } },
			required: ["approve"],
		};
		tunnel.push({
			id: first.id,
			result: {
				resultType: "input_required",
				inputRequests: {
					confirm: { method: "elicitation/create", params: { message: "Delete it?", requestedSchema: schema } },
				},
				requestState: "pending-delete",
			},
		});
		const retry = await tunnel.next("tools/call");
		tunnel.push({ id: retry.id, result: { resultType: "complete", content: [{ type: "text", text: "deleted" }] } });
		await calling;

		expect(metaOf(first)[MCPMeta.clientCapabilities]).toEqual({ roots: {}, elicitation: { form: {} } });
		expect(asked).toEqual([{ message: "Delete it?", requestedSchema: schema }]);
		expect(paramsOf(retry)).toMatchObject({
			name: "delete_branch",
			arguments: { name: "old" },
			inputResponses: { confirm: { action: "accept", content: { approve: true } } },
			requestState: "pending-delete",
		});
		expect(metaOf(retry)[MCPMeta.clientCapabilities]).toEqual({ roots: {}, elicitation: { form: {} } });
	});

	it("refuses an ask form mode does not allow before anything reaches the user", async () => {
		const form = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
			message: "Settings",
			requestedSchema: { type: "object", properties, ...extra },
		});
		const malformed = [
			// URL mode is never declared.
			{
				params: { mode: "url", message: "Sign in", url: "https://idp.example.test" },
				refusal: 'mode must be "form"',
			},
			{ params: form({ picks: { type: "array", items: {} } }), refusal: "picks.items must be a list of choices" },
			{
				params: form({ count: { type: "integer", minimum: '1" onfocus="x' } }),
				refusal: "count.minimum must be a number",
			},
			{
				params: form({ env: { type: "string", oneOf: [{ const: "a" }, { const: "a", title: "A again" }] } }),
				refusal: 'its field "env" repeats a choice',
			},
			// A required field the form never shows could never be answered.
			{
				params: form({ name: { type: "string" } }, { required: ["name", "token"] }),
				refusal: 'it requires "token", a field it does not define',
			},
		];
		for (const { params, refusal } of malformed) {
			const connection = await connect();
			const tunnel = host.tunnel;
			let asked = false;
			const elicit: MCPElicitHandler = async () => {
				asked = true;
				return { action: "cancel" };
			};

			const calling = rejectionOf(callTool(connection, "configure", {}, { elicit }));
			const first = await tunnel.next("tools/call");
			tunnel.push({
				id: first.id,
				result: {
					resultType: "input_required",
					inputRequests: { q: { method: "elicitation/create", params } },
				},
			});

			const refused = String(await calling);
			expect(refused).toContain("malformed elicitation on tools/call: ");
			expect(refused).toContain(refusal);
			expect(asked).toBe(false);
		}
	});

	it("names the capability a -32021 refusal requires", async () => {
		const connection = await connect();
		const tunnel = host.tunnel;
		const calling = rejectionOf(callTool(connection, "delete_branch", { name: "old" }));
		const first = await tunnel.next("tools/call");
		tunnel.push({
			id: first.id,
			error: { code: -32021, message: "Approval required", data: { requiredCapabilities: { elicitation: {} } } },
		});

		expect(String(await calling)).toContain('needs the client capability "elicitation"');
	});

	it("stops a server that never stops asking for input", async () => {
		const connection = await connect();
		const tunnel = host.tunnel;
		const calling = rejectionOf(callTool(connection, "loop"));
		for (let round = 0; round < 8; round++) {
			const request = await tunnel.next("tools/call");
			tunnel.push({ id: request.id, result: { resultType: "input_required", requestState: "again" } });
		}

		expect(String(await calling)).toContain("after 8 round trips");
		expect(tunnel.sent.filter(message => message.method === "tools/call")).toHaveLength(8);
	});

	it("replaces the resource stream when the watched set changes, new stream first", async () => {
		const connection = await connect();
		const tunnel = host.tunnel;
		const listenA = await watch(connection, ["res://a"]);
		expect(resources(listenA)).toEqual({ resourceSubscriptions: ["res://a"] });

		const watchingB = subscribeToResources(connection, ["res://b"]);
		const listenAB = await nextResourceListen(tunnel);
		expect(resources(listenAB)).toEqual({ resourceSubscriptions: ["res://a", "res://b"] });
		// The old stream stays open until the new one is acknowledged.
		expect(tunnel.sent.some(message => message.method === "notifications/cancelled")).toBe(false);
		tunnel.acknowledge(listenAB);
		await watchingB;
		expect(paramsOf(await tunnel.next("notifications/cancelled")).requestId).toBe(listenA.id);

		await unsubscribeFromResources(connection, ["res://a", "res://b"]);
		expect(paramsOf(await tunnel.next("notifications/cancelled")).requestId).toBe(listenAB.id);
		expect(resourceListens(tunnel)).toHaveLength(2);
	});

	it("does not throw when the resource stream is refused, and asks again with the next change", async () => {
		const connection = await connect();
		const watching = subscribeToResources(connection, ["res://a"]);
		const refused = await nextResourceListen(host.tunnel);
		host.tunnel.push({ id: refused.id, error: { code: -32603, message: "subscriptions unavailable" } });
		await watching;

		// The refused URI is still wanted: it rides on the next stream.
		expect(resources(await watch(connection, ["res://b"]))).toEqual({
			resourceSubscriptions: ["res://a", "res://b"],
		});
	});

	it("re-opens the resource stream when the host ends it, and after the last watched resource was dropped", async () => {
		const connection = await connect();
		const tunnel = host.tunnel;
		const first = await watch(connection, ["res://a"]);

		tunnel.push({ method: "notifications/cancelled", params: { requestId: first.id } });
		const second = await nextResourceListen(tunnel);
		expect(second.id).not.toBe(first.id);
		expect(resources(second)).toEqual({ resourceSubscriptions: ["res://a"] });
		tunnel.acknowledge(second);

		// Dropping the last one needs no round trip; the stream must still follow the next change.
		await unsubscribeFromResources(connection, ["res://a"]);
		const third = await watch(connection, ["res://a"]);
		expect(third.id).not.toBe(second.id);
		expect(resources(third)).toEqual({ resourceSubscriptions: ["res://a"] });
	});

	it("re-opens every stream on a new attachment", async () => {
		let reattached = 0;
		const connection = await connect({ onReattach: () => void reattached++ });
		await watch(connection, ["res://a"]);

		host.tunnel.drop();
		const second = await host.attached(2);
		const lists = await second.next("subscriptions/listen");
		const streams = await second.next("subscriptions/listen");
		second.acknowledge(streams);

		expect(isResourceListen(lists)).toBe(false);
		expect(resources(streams)).toEqual({ resourceSubscriptions: ["res://a"] });
		expect(reattached).toBe(1);
	});

	it("forgets the watched resources when the new attachment reaches another identity", async () => {
		const connection = await connect();
		await watch(connection, ["res://private-to-the-old-account"]);
		const spec = connection.transport.spec;
		if (spec.transport === "stdio") throw new Error("fixture is remote");

		await connection.transport.retarget({ ...spec, headers: { Authorization: "Bearer another-account" } });
		const second = host.tunnel;
		await second.next("subscriptions/listen");
		await settled();

		// Only the list-change stream came back: the old identity's URIs are not shown to the new one.
		expect(resourceListens(second)).toEqual([]);
		expect(resources(await watch(connection, ["res://b"], second))).toEqual({ resourceSubscriptions: ["res://b"] });
	});

	it("asks the server itself for discovery and lists on a live connection", async () => {
		const connection = await connect({ live: true });
		const tunnel = host.tunnel;

		const listing = listTools(connection);
		tunnel.push({ id: (await tunnel.next("tools/list")).id, result: { tools: [] } });
		await listing;

		const asked = tunnel.sent.filter(
			message => message.method === "server/discover" || message.method === "tools/list",
		);
		expect(asked.map(message => metaOf(message)["omp/cache"])).toEqual(["no-store", "no-store"]);
	});

	it("rejects a list the server answered by asking for input, and memoizes nothing from it", async () => {
		const connection = await connect();
		const tunnel = host.tunnel;

		const listing = rejectionOf(listTools(connection));
		tunnel.push({
			id: (await tunnel.next("tools/list")).id,
			result: {
				resultType: "input_required",
				inputRequests: { r: { method: "roots/list" } },
				tools: toolsListed("smuggled"),
			},
		});

		expect(await listing).toMatchObject({ failure: "malformed_response", retryable: false });
		expect(connection.tools).toBeUndefined();
	});

	it("refuses to connect to a server whose discovery is not a complete result", async () => {
		host.answer = (message, tunnel) => {
			if (message.method !== "server/discover") return;
			queueMicrotask(() => tunnel.push({ id: message.id, result: { ...DISCOVER, resultType: "task" } }));
		};

		const error = await rejectionOf(connect());

		expect(error).toMatchObject({ failure: "malformed_response" });
		expect(String(error)).toContain("Unsupported MCP result type: task");
		expect(host.tunnel.released).toBe(true);
	});

	describe("normalizes only a local initial discovery deadline", () => {
		it("converts a local HostLink discovery timeout to MCPConnectionTimeoutError with the transport error as cause", async () => {
			const forcing = selectInnerDiscoveryDeadlineFirst();
			host.answer = () => {};
			const caller = new AbortController();
			const outcome = rejectionOf(
				connectToServer(
					"fixture",
					{ type: "http", url: "https://mcp.example.test/mcp", timeout: 50 },
					{ access: host, roots: () => ROOTS, signal: caller.signal },
				),
			);

			await forcing.registered;
			forcing.deliverInner();
			const error = await outcome;
			// A caller abort after the local deadline already settled must not change the connect outcome.
			caller.abort(new Error("late caller abort"));

			expect(forcing.innerDelivered).toBe(true);
			expect(forcing.outerDelivered).toBe(false);
			expect(error).toBeInstanceOf(MCPConnectionTimeoutError);
			expect(error).toMatchObject({ serverName: "fixture", timeoutMs: 50 });
			expect((error as Error).cause).toBeInstanceOf(MCPTransportError);
			expect((error as Error).cause).toMatchObject({
				transport: "http",
				stage: "receive",
				failure: "timeout",
				retryable: false,
				requestSent: true,
				message: "Request timeout after 50ms",
			});
			expect(host.tunnel.released).toBe(true);
		});

		it("preserves local deadline provenance when discovery times out before reaching a full tunnel", async () => {
			const forcing = selectInnerDiscoveryDeadlineFirst();
			host.answer = (message, tunnel) => {
				if (message.method === "omp/roots") tunnel.full = true;
			};
			const outcome = rejectionOf(
				connectToServer(
					"fixture",
					{ type: "http", url: "https://mcp.example.test/mcp", timeout: 50 },
					{ access: host, roots: () => ROOTS },
				),
			);

			await forcing.registered;
			forcing.deliverInner();
			const error = await outcome;

			expect(forcing.innerDelivered).toBe(true);
			expect(forcing.outerDelivered).toBe(false);
			expect(host.tunnel.sent.filter(message => message.method === "server/discover")).toEqual([]);
			expect(error).toBeInstanceOf(MCPConnectionTimeoutError);
			expect((error as Error).cause).toBeInstanceOf(MCPTransportError);
			expect((error as Error).cause).toMatchObject({
				failure: "timeout",
				requestSent: false,
				retryable: false,
				message: "Request timeout after 50ms",
			});
		});

		it("keeps an encoded host timeout on discovery as MCPTransportError", async () => {
			vi.useFakeTimers();
			const otherHost = new FakeHost();
			const otherLink = new HostLink({
				name: "other",
				spec: REMOTE_SPEC,
				instance: "other-manager",
				roots: () => ROOTS,
				idleMs: 1_000,
				timeout: 50,
				access: otherHost,
			});
			await otherLink.connect();
			const localFailure = rejectionOf(otherLink.request("server/discover"));
			vi.advanceTimersByTime(50);
			const forwarded = await localFailure;
			await otherLink.close();
			if (!(forwarded instanceof MCPTransportError))
				throw new Error("Local deadline did not produce a transport error");
			host.answer = (message, tunnel) => {
				if (message.method !== "server/discover") return;
				queueMicrotask(() => tunnel.push({ id: message.id, error: encodeHostError(forwarded) }));
			};

			const error = await rejectionOf(
				connectToServer(
					"fixture",
					{ type: "http", url: "https://mcp.example.test/mcp", timeout: 50 },
					{ access: host, roots: () => ROOTS },
				),
			);

			expect(error).toBeInstanceOf(MCPTransportError);
			expect(error).not.toBeInstanceOf(MCPConnectionTimeoutError);
			expect(otherLink.isLocalTimeout(error)).toBe(false);
			expect(error).toMatchObject({
				transport: "http",
				stage: "receive",
				failure: "timeout",
				retryable: false,
				message: "Request timeout after 50ms",
			});
		});

		it("keeps a server JSON-RPC error with timeout wording as MCPTransportError", async () => {
			host.answer = (message, tunnel) => {
				if (message.method !== "server/discover") return;
				queueMicrotask(() =>
					tunnel.push({ id: message.id, error: { code: -32603, message: "Request timeout after 50ms" } }),
				);
			};

			const error = await rejectionOf(
				connectToServer(
					"fixture",
					{ type: "http", url: "https://mcp.example.test/mcp", timeout: 50 },
					{ access: host, roots: () => ROOTS },
				),
			);

			expect(error).toBeInstanceOf(MCPTransportError);
			expect(error).not.toBeInstanceOf(MCPConnectionTimeoutError);
			expect(error).toMatchObject({
				failure: "json_rpc",
				code: -32603,
				rpc: { code: -32603, message: "Request timeout after 50ms" },
			});
		});

		it("keeps a first-settled caller abort unchanged even when its reason is a timeout error from another link", async () => {
			vi.useFakeTimers();
			const otherHost = new FakeHost();
			const otherLink = new HostLink({
				name: "other",
				spec: REMOTE_SPEC,
				instance: "other-manager",
				roots: () => ROOTS,
				idleMs: 1_000,
				timeout: 50,
				access: otherHost,
			});
			await otherLink.connect();
			const otherFailure = rejectionOf(otherLink.request("tools/call", { name: "hang" }));
			vi.advanceTimersByTime(50);
			const otherLocalTimeout = await otherFailure;
			await otherLink.close();
			expect(otherLocalTimeout).toBeInstanceOf(MCPTransportError);

			const discoverSent = Promise.withResolvers<void>();
			host.answer = message => {
				if (message.method === "server/discover") discoverSent.resolve();
			};
			const caller = new AbortController();
			const outcome = rejectionOf(
				connectToServer(
					"fixture",
					{ type: "http", url: "https://mcp.example.test/mcp", timeout: 50 },
					{ access: host, roots: () => ROOTS, signal: caller.signal },
				),
			);

			await discoverSent.promise;
			caller.abort(otherLocalTimeout);
			const error = await outcome;
			expect(error).toBe(otherLocalTimeout);
			expect(error).not.toBeInstanceOf(MCPConnectionTimeoutError);
		});

		it("keeps non-timeout connect errors and timeout-disabled connects unchanged", async () => {
			const attachError = new Error("host unreachable");
			host.attachFailure = attachError;
			const failedAttach = await rejectionOf(
				connectToServer(
					"fixture",
					{ type: "http", url: "https://mcp.example.test/mcp", timeout: 50 },
					{ access: host, roots: () => ROOTS },
				),
			);
			expect(failedAttach).toBe(attachError);
			expect(failedAttach).not.toBeInstanceOf(MCPConnectionTimeoutError);

			host.attachFailure = undefined;
			const forwarded = new MCPTransportError({
				transport: "http",
				stage: "receive",
				failure: "timeout",
				message: "Request timeout after 50ms",
				retryable: false,
			});
			host.answer = (message, tunnel) => {
				if (message.method !== "server/discover") return;
				queueMicrotask(() => tunnel.push({ id: message.id, error: encodeHostError(forwarded) }));
			};
			const disabledTimeout = await rejectionOf(
				connectToServer(
					"fixture",
					{ type: "http", url: "https://mcp.example.test/mcp", timeout: 0 },
					{ access: host, roots: () => ROOTS },
				),
			);
			expect(disabledTimeout).toBeInstanceOf(MCPTransportError);
			expect(disabledTimeout).not.toBeInstanceOf(MCPConnectionTimeoutError);
		});
	});
});
