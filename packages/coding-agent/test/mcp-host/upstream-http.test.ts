import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { MCPTransportError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import {
	MCP_CREDENTIALS_METHOD,
	type McpHostAccess,
	type McpRemoteSpec,
	type McpTunnel,
	mcpIdentity,
	mcpPublicIdentity,
} from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { encodeMcpHeaderValue, HttpUpstream } from "@oh-my-pi/pi-coding-agent/mcp/host/http-upstream";
import { LocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import type { McpPeer } from "@oh-my-pi/pi-coding-agent/mcp/host/peer";
import { mcpUpstreams } from "@oh-my-pi/pi-coding-agent/mcp/host/peers";
import { MCP_LEGACY_TTL_MS, McpStore } from "@oh-my-pi/pi-coding-agent/mcp/host/store";
import { HostLink } from "@oh-my-pi/pi-coding-agent/mcp/link";
import { analyzeAuthError } from "@oh-my-pi/pi-coding-agent/mcp/oauth-discovery";
import {
	MCP_LEGACY_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION,
	MCPMeta,
	requestMeta,
} from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import * as piUtils from "@oh-my-pi/pi-utils";
import { postmortem, removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { nextTask } from "../../../ai/test/helpers";
import { rejectionOf, trackUnhandled } from "../helpers/rejection";
import { httpSpec, realDeps } from "./upstream-support";

interface Seen {
	method: string;
	headers: Headers;
	body: Record<string, unknown>;
}

type Respond = (seen: Seen, request: Request) => Response | Promise<Response>;

const encoder = new TextEncoder();
const SSE = { headers: { "Content-Type": "text/event-stream" } };
/** Long enough for a hung promise to be a bug, short enough to fail fast. */
const SETTLE_MS = 2_000;

const servers: { stop(force: boolean): unknown }[] = [];
const peers: McpPeer[] = [];
const upstreams: HttpUpstream[] = [];

afterEach(async () => {
<<<<<<< HEAD
	vi.restoreAllMocks();
||||||| 571236a1085b
=======
	vi.useRealTimers();
>>>>>>> 899836acd5f0
	for (const peer of peers.splice(0)) await peer.close("test over");
	for (const upstream of upstreams.splice(0)) await upstream.close();
	for (const server of servers.splice(0)) await server.stop(true);
	vi.restoreAllMocks();
});

/** Resolves once the client has the head of its `nth` response from now on, and has turned to that response's body. */
function responseHead(nth = 1): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const realFetch = globalThis.fetch;
	let heads = 0;
	const observed = async (...args: Parameters<typeof fetch>): Promise<Response> => {
		const response = await realFetch(...args);
		if (++heads === nth) setImmediate(resolve);
		return response;
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(observed, { preconnect: realFetch.preconnect }));
	return promise;
}

/** An MCP endpoint whose every request is recorded and answered by `respond`. */
function serve(respond: Respond): { url: string; seen: Seen[] } {
	const seen: Seen[] = [];
	const server = Bun.serve({
		port: 0,
		// The client's waits are the subject; a server-side idle timer would end them first.
		idleTimeout: 0,
		async fetch(request) {
			const text = await request.text();
			const body: Record<string, unknown> = text.length > 0 ? JSON.parse(text) : {};
			const entry: Seen = { method: request.method, headers: request.headers, body };
			seen.push(entry);
			return respond(entry, request);
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}/mcp`, seen };
}

/** A raw TCP listener, for responses no HTTP server would produce. */
function listen(socket: Bun.SocketHandler<undefined>): string {
	const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket });
	servers.push(listener);
	return `http://127.0.0.1:${listener.port}/mcp`;
}

function json(id: unknown, result: Record<string, unknown>): Response {
	return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
}

function rpcError(status: number, id: unknown, code: number, message: string, data?: unknown): Response {
	return Response.json({ jsonrpc: "2.0", id, error: { code, message, data } }, { status });
}

function sse(frames: Record<string, unknown>[]): Response {
	return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), SSE);
}

/** A response that sends `prefix` and then stays open without another byte. */
function stalled(prefix: string, init: ResponseInit): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(prefix));
			},
		}),
		init,
	);
}

const methodsOf = (seen: Seen[]) => seen.map(entry => entry.method);

function paramsOf(seen: Seen): Record<string, unknown> {
	const params = seen.body.params;
	if (typeof params !== "object" || params === null) throw new Error("request without params");
	return { ...params };
}

function progressTokenOf(seen: Seen): unknown {
	const meta = paramsOf(seen)._meta;
	return typeof meta === "object" && meta !== null && "progressToken" in meta ? meta.progressToken : undefined;
}

function progressFrame(progressToken: unknown, progress: unknown, rest: Record<string, unknown> = {}) {
	return { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress, ...rest } };
}

async function modernPeer(url: string): Promise<McpPeer> {
	const peer = await mcpUpstreams.start(httpSpec(url), "modern", realDeps());
	peers.push(peer);
	return peer;
}

interface LegacyServer {
	/** Capabilities the `initialize` answer declares. */
	capabilities?: Record<string, unknown>;
	/** Answers the GET for the server-message stream; refused with 405 when absent. */
	listener?: (seen: Seen) => Response | Promise<Response>;
	protocolVersion?: string;
	serverInfo?: Record<string, unknown>;
}

/** A handshake-era endpoint: it answers the handshake itself and leaves every other POST to `respond`. */
function serveLegacy(respond: Respond, options: LegacyServer = {}): { url: string; seen: Seen[] } {
	return serve((entry, request) => {
		if (entry.method === "GET") return options.listener?.(entry) ?? new Response(null, { status: 405 });
		if (entry.method === "DELETE") return new Response(null, { status: 204 });
		if (entry.body.method === "initialize") {
			return Response.json(
				{
					jsonrpc: "2.0",
					id: entry.body.id,
					result: {
						protocolVersion: options.protocolVersion ?? "2025-11-25",
						capabilities: options.capabilities ?? {},
						serverInfo: options.serverInfo ?? { name: "legacy-http", version: "1.0.0" },
					},
				},
				{ headers: { "Mcp-Session-Id": "session-1" } },
			);
		}
		if (entry.body.method === "notifications/initialized") return new Response(null, { status: 202 });
		return respond(entry, request);
	});
}

async function legacyPeer(url: string, overrides: Partial<McpRemoteSpec> = {}): Promise<McpPeer> {
	const peer = await mcpUpstreams.start({ ...httpSpec(url), ...overrides }, "legacy", realDeps());
	peers.push(peer);
	return peer;
}

/** A connected handshake-era upstream without a session, for what the binding does below the handshake. */
async function legacyUpstream(url: string, overrides: Partial<McpRemoteSpec> = {}): Promise<HttpUpstream> {
	const upstream = new HttpUpstream({ ...httpSpec(url), ...overrides }, "legacy");
	upstreams.push(upstream);
	await upstream.connect();
	return upstream;
}

interface ObservedFetch {
	signal: AbortSignal | undefined;
	headers: Promise<void>;
	bodyRead: Promise<void>;
}

/** Forward real HTTP unchanged, exposing the phases in which a test cancels or advances its clock. */
function observeFetches(): (index: number) => Promise<ObservedFetch> {
	const realFetch = globalThis.fetch;
	const started: PromiseWithResolvers<ObservedFetch>[] = [];
	const slot = (index: number) => {
		started[index] ??= Promise.withResolvers<ObservedFetch>();
		return started[index];
	};
	let count = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const headers = Promise.withResolvers<void>();
				const bodyRead = Promise.withResolvers<void>();
				slot(count++).resolve({
					signal: init?.signal ?? undefined,
					headers: headers.promise,
					bodyRead: bodyRead.promise,
				});
				const response = await realFetch(input, init);
				for (const reader of ["json", "text"] as const) {
					const read = response[reader].bind(response);
					Object.defineProperty(response, reader, {
						value: () => {
							bodyRead.resolve();
							return read();
						},
					});
				}
				headers.resolve();
				return response;
			},
			{ preconnect: realFetch.preconnect },
		),
	);
	return index => slot(index).promise;
}

describe("Mcp header value encoding", () => {
	const b64 = (value: string) => `=?base64?${Buffer.from(value).toString("base64")}?=`;
	it.each([
		["get_weather", "get_weather"],
		["two words", "two words"],
		[42, "42"],
		[true, "true"],
		["météo", b64("météo")],
		[" padded", b64(" padded")],
		// A plain value that reads as the sentinel must be encoded so the server does not decode it.
		["=?base64?abc?=", b64("=?base64?abc?=")],
	] as const)("encodes %p as %p", (value, encoded) => {
		expect(encodeMcpHeaderValue(value)).toBe(encoded);
	});
});

describe("modern Streamable HTTP binding", () => {
	it("POSTs each request with the metadata headers and no session", async () => {
		const { url, seen } = serve(({ body }) => json(body.id, { content: [] }));
		const upstream = new HttpUpstream(
			httpSpec(url, { "MCP-Protocol-Version": "1999-01-01", "X-Api-Key": "k" }),
			"modern",
		);
		await upstream.connect();

		await upstream.request("tools/call", { name: "météo", arguments: {}, _meta: requestMeta() });
		await upstream.request("resources/read", { uri: "file:///a.txt", _meta: requestMeta() });
		await upstream.request("tools/list", { _meta: requestMeta() });
		await upstream.close();

		expect(seen.map(entry => entry.method)).toEqual(["POST", "POST", "POST"]);
		const [call, read, list] = seen.map(entry => entry.headers);
		expect(call.get("MCP-Protocol-Version")).toBe(MCP_PROTOCOL_VERSION);
		expect(call.get("Mcp-Method")).toBe("tools/call");
		expect(call.get("Mcp-Name")).toBe(`=?base64?${Buffer.from("météo").toString("base64")}?=`);
		expect(call.get("Accept")).toBe("application/json, text/event-stream");
		expect(call.get("Content-Type")).toBe("application/json");
		expect(call.get("X-Api-Key")).toBe("k");
		expect(call.get("Mcp-Session-Id")).toBeNull();
		expect(read.get("Mcp-Method")).toBe("resources/read");
		expect(read.get("Mcp-Name")).toBe("file:///a.txt");
		expect(list.get("Mcp-Method")).toBe("tools/list");
		expect(list.get("Mcp-Name")).toBeNull();
	});

	it("reads an SSE response: progress first, then the result", async () => {
		const { url } = serve(entry =>
			sse([
				progressFrame(progressTokenOf(entry), 1, { total: 2 }),
				{
					jsonrpc: "2.0",
					id: entry.body.id,
					result: { resultType: "complete", content: [{ type: "text", text: "done" }] },
				},
			]),
		);
		const peer = await modernPeer(url);
		const progress: Record<string, unknown>[] = [];

		const result = await peer.request(
			"tools/call",
			{ name: "slow", arguments: {}, _meta: requestMeta() },
			{ onProgress: update => progress.push(update) },
		);

		expect(result).toEqual({ resultType: "complete", content: [{ type: "text", text: "done" }] });
		expect(progress).toEqual([{ progress: 1, total: 2 }]);
	});

	it("keeps a listen stream open, delivers its notifications, and closes the stream to cancel", async () => {
		const cancelled = Promise.withResolvers<void>();
		const push = Promise.withResolvers<(frame: Record<string, unknown>) => void>();
		const { url, seen } = serve(({ body }) => {
			const encoder = new TextEncoder();
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					const send = (frame: Record<string, unknown>) =>
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
					send({
						jsonrpc: "2.0",
						method: "notifications/subscriptions/acknowledged",
						params: { notifications: { toolsListChanged: true }, _meta: { [MCPMeta.subscriptionId]: body.id } },
					});
					push.resolve(send);
				},
				cancel() {
					cancelled.resolve();
				},
			});
			return new Response(stream, SSE);
		});
		const peer = await modernPeer(url);
		const methods: string[] = [];
		const delivered = Promise.withResolvers<void>();

		const subscription = await peer.listen(
			{ toolsListChanged: true, promptsListChanged: true },
			requestMeta(),
			method => {
				methods.push(method);
				delivered.resolve();
			},
		);
		expect(subscription.acknowledged).toEqual({ toolsListChanged: true });
		expect(seen[0].headers.get("Mcp-Method")).toBe("subscriptions/listen");
		expect(paramsOf(seen[0]).notifications).toEqual({ toolsListChanged: true, promptsListChanged: true });

		(await push.promise)({
			jsonrpc: "2.0",
			method: "notifications/tools/list_changed",
			params: { _meta: { [MCPMeta.subscriptionId]: seen[0].body.id } },
		});
		await delivered.promise;
		expect(methods).toEqual(["notifications/tools/list_changed"]);

		subscription.close();
		await subscription.ended;
		await cancelled.promise;
		expect(seen.map(entry => entry.method)).toEqual(["POST"]);
	});

	it("surfaces a JSON-RPC error body under an error status as the server's own error", async () => {
		const { url } = serve(({ body }) => rpcError(400, body.id, -32602, "Unknown tool: nope"));
		const peer = await modernPeer(url);

		const failure = await rejectionOf(
			peer.request("tools/call", { name: "nope", arguments: {}, _meta: requestMeta() }),
		);

		expect(failure).toBeInstanceOf(MCPTransportError);
		expect(failure).toMatchObject({ failure: "json_rpc", rpc: { code: -32602, message: "Unknown tool: nope" } });
	});

	it("keeps the auth challenge of a 401 readable for OAuth discovery while redacting echoed credentials", async () => {
		const metadataUrl = "https://auth.example.test/prm/probe";
		const { url } = serve(
			() =>
				new Response("rejected Authorization: Bearer server-secret", {
					status: 401,
					headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"` },
				}),
		);
		const peer = await modernPeer(url);

		const failure = await peer.request("tools/list", { _meta: requestMeta() }).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(MCPTransportError);
		if (!(failure instanceof MCPTransportError)) return;
		expect(failure.failure).toBe("http_status");
		expect(failure.code).toBe(401);
		expect(failure.message).not.toContain("server-secret");
		const auth = analyzeAuthError(failure, url);
		expect(auth.requiresAuth).toBe(true);
		expect(auth.resourceMetadataUrl).toBe(metadataUrl);
	});
});

describe("x-mcp-header on Streamable HTTP", () => {
	const tools = [
		{
			name: "deploy",
			inputSchema: {
				type: "object",
				properties: {
					region: { type: "string", "x-mcp-header": "Region" },
					options: { type: "object", properties: { replicas: { type: "integer", "x-mcp-header": "Replicas" } } },
					note: { type: "string", "x-mcp-header": "Note" },
				},
			},
		},
		{
			name: "bad_type",
			inputSchema: { type: "object", properties: { ratio: { type: "number", "x-mcp-header": "Ratio" } } },
		},
		{
			name: "bad_position",
			inputSchema: {
				type: "object",
				properties: { list: { type: "array", items: { type: "string", "x-mcp-header": "Item" } } },
			},
		},
		{ name: "plain", inputSchema: { type: "object", properties: {} } },
		{
			// The key appears only inside instance data, where it is a value like any other.
			name: "data_only",
			inputSchema: {
				type: "object",
				properties: {
					zone: { type: "string", "x-mcp-header": "Zone" },
					mode: {
						type: "object",
						default: { "x-mcp-header": "Default" },
						const: { "x-mcp-header": "Const" },
						examples: [{ "x-mcp-header": "Example" }],
						enum: [{ "x-mcp-header": "Enum" }],
					},
				},
			},
		},
		{
			name: "bad_combinator",
			inputSchema: {
				type: "object",
				properties: {},
				anyOf: [{ properties: { region: { type: "string", "x-mcp-header": "Region" } } }],
			},
		},
		{
			name: "bad_definition",
			inputSchema: {
				type: "object",
				properties: {},
				$defs: { region: { type: "string", "x-mcp-header": "Region" } },
			},
		},
	];
	const respond: Respond = ({ body }) =>
		body.method === "tools/list" ? json(body.id, { tools, ttlMs: 0 }) : json(body.id, { content: [] });

	it("drops tools with invalid annotations from tools/list", async () => {
		const { url } = serve(respond);
		const peer = await modernPeer(url);

		const list = await peer.request("tools/list", { _meta: requestMeta() });

		expect(list.tools).toMatchObject([{ name: "deploy" }, { name: "plain" }, { name: "data_only" }]);
		expect(list.tools).toHaveLength(3);
	});

	it("reads annotations at schema positions only, not inside default, const, examples or enum values", async () => {
		const { url, seen } = serve(respond);
		const peer = await modernPeer(url);

		await peer.request("tools/call", {
			name: "data_only",
			arguments: { zone: "b", mode: { "x-mcp-header": "Default" } },
			_meta: requestMeta(),
		});

		const call = seen.find(entry => entry.body.method === "tools/call");
		expect(call?.headers.get("Mcp-Param-Zone")).toBe("b");
		for (const name of ["Default", "Const", "Example", "Enum"]) {
			expect(call?.headers.get(`Mcp-Param-${name}`)).toBeNull();
		}
	});

	describe("the schema fetch before a call to a tool not seen yet", () => {
		const callDeploy = { name: "deploy", arguments: { region: "eu-west-1" }, _meta: requestMeta() };

		/** A server whose `tools/list` stays unanswered until `answer` is called. */
		function serveSlowList() {
			const asked = Promise.withResolvers<void>();
			const abandoned = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<void>();
			const served = serve(async ({ body }, request) => {
				if (body.method !== "tools/list") return json(body.id, { content: [] });
				request.signal.addEventListener("abort", () => abandoned.resolve());
				asked.resolve();
				await answer.promise;
				return json(body.id, { tools, ttlMs: 0 });
			});
			return { ...served, asked: asked.promise, abandoned: abandoned.promise, answer: answer.resolve };
		}

		it("lets a cancelled call leave and abandons the fetch once no call waits for it", async () => {
			const server = serveSlowList();
			const peer = await modernPeer(server.url);
			const caller = new AbortController();
			const calling = peer.request("tools/call", callDeploy, { signal: caller.signal });
			await server.asked;

			caller.abort(new Error("the user pressed escape"));

			expect(await withTimeout(rejectionOf(calling), SETTLE_MS, "the call outlived its caller")).toBeInstanceOf(
				MCPTransportError,
			);
			await withTimeout(server.abandoned, SETTLE_MS, "the fetch went on with nobody waiting");
			expect(server.seen.map(entry => entry.body.method)).toEqual(["tools/list"]);
			server.answer();
		});

		it("keeps the fetch going for the calls that still wait when one of them is cancelled", async () => {
			const server = serveSlowList();
			const peer = await modernPeer(server.url);
			const impatient = new AbortController();
			const cancelled = peer.request("tools/call", callDeploy, { signal: impatient.signal });
			const patient = peer.request("tools/call", callDeploy);
			await server.asked;

			impatient.abort();
			expect(await withTimeout(rejectionOf(cancelled), SETTLE_MS, "the call outlived its caller")).toBeInstanceOf(
				MCPTransportError,
			);
			server.answer();

			expect(await withTimeout(patient, SETTLE_MS, "the waiting call never finished")).toMatchObject({
				content: [],
			});
			expect(server.seen.map(entry => entry.body.method)).toEqual(["tools/list", "tools/call"]);
			expect(server.seen[1].headers.get("Mcp-Param-Region")).toBe("eu-west-1");
		});

		it("gives up after the spec's bound when the server never answers the list, and never sends the call", async () => {
			const server = serveSlowList();
			const peer = await mcpUpstreams.start({ ...httpSpec(server.url), timeoutMs: 150 }, "modern", realDeps());
			peers.push(peer);

			const failure = await withTimeout(
				rejectionOf(peer.request("tools/call", callDeploy)),
				SETTLE_MS,
				"the fetch was not bounded",
			);

			expect(failure).toMatchObject({ failure: "timeout", requestSent: false });
			expect(server.seen.map(entry => entry.body.method)).toEqual(["tools/list"]);
			server.answer();
		});
	});

	it("mirrors annotated arguments into Mcp-Param headers, learning the schema first when it has not seen it", async () => {
		const { url, seen } = serve(respond);
		const peer = await modernPeer(url);

		await peer.request("tools/call", {
			name: "deploy",
			arguments: { region: "eu-west-1", options: { replicas: 3 }, note: null },
			_meta: requestMeta(),
		});

		expect(seen.map(entry => entry.body.method)).toEqual(["tools/list", "tools/call"]);
		const headers = seen[1].headers;
		expect(headers.get("Mcp-Name")).toBe("deploy");
		expect(headers.get("Mcp-Param-Region")).toBe("eu-west-1");
		expect(headers.get("Mcp-Param-Replicas")).toBe("3");
		expect(headers.get("Mcp-Param-Note")).toBeNull();
	});
});

function hostLink(host: McpHostAccess, spec: McpRemoteSpec, instance = "first", timeout?: number): HostLink {
	return new HostLink({ name: "fixture", spec, instance, roots: () => [], idleMs: 0, timeout, access: host });
}

describe("era probe of a remote server", () => {
	it("takes a discover result as modern", async () => {
		const { url, seen } = serve(({ body }) =>
			json(body.id, {
				supportedVersions: [MCP_PROTOCOL_VERSION],
				capabilities: { tools: {} },
				ttlMs: 1000,
				cacheScope: "public",
			}),
		);

		const result = await mcpUpstreams.probe(httpSpec(url), realDeps());

		expect(result.era).toBe("modern");
		expect(result.discover).toMatchObject({ supportedVersions: [MCP_PROTOCOL_VERSION], cacheScope: "public" });
		expect(seen[0].headers.get("Mcp-Method")).toBe("server/discover");
	});

	it("falls back to the handshake when discover lists only a handshake-era revision", async () => {
		// Dagu 2.27.0 answers server/discover, but only advertises 2025-11-25, and refuses every 2026-07-28 request in plain text.
		const { url, seen } = serveLegacy(({ body }) => {
			if (body.method === "server/discover") {
				return json(body.id, {
					supportedVersions: [MCP_LEGACY_PROTOCOL_VERSION],
					capabilities: { tools: {} },
					ttlMs: 1000,
					cacheScope: "public",
				});
			}
			return new Response('Bad Request: protocol version "2026-07-28" is only supported on stateless HTTP servers', {
				status: 400,
			});
		});

		const result = await mcpUpstreams.probe(httpSpec(url), realDeps());

		expect(result.era).toBe("legacy");
		const initialize = seen.find(entry => entry.body.method === "initialize");
		expect(initialize && paramsOf(initialize).protocolVersion).toBe(MCP_LEGACY_PROTOCOL_VERSION);
	});

	it.each([
		["this", { supported: [MCP_PROTOCOL_VERSION] }],
		["future", { supported: ["2027-01-01"] }],
		["unknown older", { supported: ["2025-07-09"] }],
		["malformed", { supported: "2025-06-18" }],
		["malformed list", { supported: ["2025-06-18", 1] }],
		["missing", undefined],
	] as const)("takes a 32022 with %s revision data as modern, without initialize", async (_label, data) => {
		const { url, seen } = serve(({ body }) => rpcError(400, body.id, -32022, "Unsupported protocol version", data));

		expect(await mcpUpstreams.probe(httpSpec(url), realDeps())).toEqual({ era: "modern" });
		expect(seen.map(entry => entry.body.method)).toEqual(["server/discover"]);
	});

	const OLD_HTTP = {
		protocolVersion: "2025-06-18",
		capabilities: { prompts: {} },
		serverInfo: { name: "old-http", version: "0.9" },
	};

	it("falls back to initialize when a 32022 lists a compatible legacy revision, whatever status carries it", async () => {
		// Not one of the statuses a handshake-era endpoint gives an unknown POST: the advertised revision decides.
		const { url, seen } = serveLegacy(
			({ body }) => rpcError(409, body.id, -32022, "Unsupported protocol version", { supported: ["2025-06-18"] }),
			OLD_HTTP,
		);

		expect((await mcpUpstreams.probe(httpSpec(url), realDeps())).era).toBe("legacy");
		expect(seen.map(entry => entry.body.method).slice(0, 2)).toEqual(["server/discover", "initialize"]);
	});

	it("falls back to initialize on a plain 400 and reports a legacy server", async () => {
		const { url, seen } = serveLegacy(() => new Response("Bad Request: session required", { status: 400 }), OLD_HTTP);

		const result = await mcpUpstreams.probe(httpSpec(url), realDeps());

		expect(result.era).toBe("legacy");
		expect(result.discover).toMatchObject({
			supportedVersions: [MCP_PROTOCOL_VERSION],
			capabilities: { prompts: {} },
			_meta: { [MCPMeta.serverInfo]: { name: "old-http", version: "0.9" } },
		});
		const initialize = seen.find(entry => entry.body.method === "initialize");
		expect(initialize && paramsOf(initialize).protocolVersion).toBe(MCP_LEGACY_PROTOCOL_VERSION);
		expect(initialize?.headers.get("MCP-Protocol-Version")).toBeNull();
		// The throwaway session is ended again.
		const closing = seen.at(-1);
		expect(closing?.method).toBe("DELETE");
		expect(closing?.headers.get("Mcp-Session-Id")).toBe("session-1");
	});

	it("falls back to initialize on a plain 415 and reports a legacy server", async () => {
		// rmcp 0.2.1 cannot deserialize an unknown method and refuses the body as unsupported media.
		const { url, seen } = serveLegacy(
			() =>
				new Response(
					"fail to deserialize request body data did not match any variant of untagged enum JsonRpcMessage",
					{
						status: 415,
						headers: { "Content-Type": "text/plain" },
					},
				),
		);

		const result = await mcpUpstreams.probe(httpSpec(url), realDeps());

		expect(result.era).toBe("legacy");
		expect(seen.filter(entry => entry.method === "POST").map(entry => entry.body.method)).toEqual([
			"server/discover",
			"initialize",
			"notifications/initialized",
		]);
	});

	it("connects to a legacy server that answers discovery with a plain 422", async () => {
		const { url, seen } = serveLegacy(
			() => new Response("Unexpected message, expect initialize request", { status: 422 }),
		);

		const result = await mcpUpstreams.probe(httpSpec(url), realDeps());

		expect(result.era).toBe("legacy");
		expect(seen.filter(entry => entry.method === "POST").map(entry => entry.body.method)).toEqual([
			"server/discover",
			"initialize",
			"notifications/initialized",
		]);
	});

	it("keeps a recognized modern protocol error on 422 in the modern era", async () => {
		const { url, seen } = serve(({ body }) =>
			rpcError(422, body.id, -32022, "Unsupported protocol version", { supported: [MCP_PROTOCOL_VERSION] }),
		);

		expect(await mcpUpstreams.probe(httpSpec(url), realDeps())).toEqual({ era: "modern" });
		expect(seen.map(entry => entry.body.method)).toEqual(["server/discover"]);
	});

	it("passes an auth challenge through instead of guessing an era", async () => {
		const { url, seen } = serve(
			() => new Response("denied", { status: 401, headers: { "WWW-Authenticate": "Bearer" } }),
		);

		expect(await rejectionOf(mcpUpstreams.probe(httpSpec(url), realDeps()))).toMatchObject({
			code: 401,
			message: "HTTP 401: denied [WWW-Authenticate: Bearer]",
		});
		expect(seen).toHaveLength(1);
	});
});

describe("era cache through the local HTTP host", () => {
	it("reprobes a v1 era on upgrade while preserving cached results and the newly learned era", async () => {
		const { url, seen } = serveLegacy(({ body }) =>
			rpcError(400, body.id, -32022, "Unsupported protocol version", { supported: [MCP_LEGACY_PROTOCOL_VERSION] }),
		);
		const spec = httpSpec(url);
		const eraKey = mcpPublicIdentity(spec);
		const resultKey = mcpIdentity(spec);
		const result = { resultType: "complete", tools: [{ name: "cached", inputSchema: { type: "object" } }] };
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-era-"));
		const store = McpStore.open(dir);
		const host = new LocalMcpHost({ store, upstreams: mcpUpstreams });
		const link = hostLink(host, spec);
		try {
			const db = new Database(":memory:");
			try {
				db.exec(`
					CREATE TABLE eras (key TEXT PRIMARY KEY, era TEXT NOT NULL, probed_at INTEGER NOT NULL);
					CREATE TABLE results (
						key TEXT NOT NULL, method TEXT NOT NULL, params TEXT NOT NULL, result TEXT NOT NULL,
						received_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, used_at INTEGER NOT NULL,
						PRIMARY KEY (key, method, params)
					);
					PRAGMA user_version = 1;
				`);
				const now = Date.now();
				db.run("INSERT INTO eras VALUES (?, 'modern', ?), ('another', 'legacy', ?)", [eraKey, now, now]);
				db.run("INSERT INTO results VALUES (?, 'tools/list', '{}', ?, ?, 60000, ?)", [
					resultKey,
					JSON.stringify(result),
					now,
					now,
				]);
				await Bun.write(path.join(dir, "cache.db"), db.serialize());
			} finally {
				db.close();
			}

			await link.connect();
			expect(seen.slice(0, 2).map(entry => entry.body.method)).toEqual(["server/discover", "initialize"]);
			expect(await link.request<typeof result>("tools/list")).toEqual(result);
			expect(seen.some(entry => entry.body.method === "tools/list")).toBe(false);
			expect(store.era("another")).toBeUndefined();
			store.close();
			expect(store.era(eraKey)?.era).toBe("legacy");
		} finally {
			await link.close();
			await host.dispose();
			await removeWithRetries(dir);
		}
	});

	it("returns a cached modern link's original rejection, then uses legacy without replaying the call", async () => {
		const error = {
			code: -32022,
			message: "Please initialize a legacy session",
			data: { requested: MCP_PROTOCOL_VERSION, supported: [MCP_LEGACY_PROTOCOL_VERSION] },
		};
		const backgroundDiscover = Promise.withResolvers<void>();
		const { url, seen } = serveLegacy(async ({ body, headers }) => {
			if (body.method === "server/discover") backgroundDiscover.resolve();
			if (body.method === "tools/list") return json(body.id, { tools: [{ name: "echo" }] });
			if (body.method === "tools/call" && headers.get("Mcp-Protocol-Version") === MCP_LEGACY_PROTOCOL_VERSION) {
				return json(body.id, { content: [{ type: "text", text: "legacy" }] });
			}
			if (body.method === "tools/call") await backgroundDiscover.promise;
			return rpcError(400, body.id, error.code, error.message, error.data);
		});
		const spec = httpSpec(url);
		const store = McpStore.memory();
		store.setEra(mcpPublicIdentity(spec), "modern");
		const host = new LocalMcpHost({ store, upstreams: mcpUpstreams });
		const link = hostLink(host, spec);
		const next = hostLink(host, spec, "second");
		const call = (target: HostLink, message: string) =>
			target.request("tools/call", { name: "echo", arguments: { message } });
		try {
			await link.connect();
			expect(seen).toHaveLength(0);
			await expect(call(link, "failed call")).rejects.toMatchObject({ rpc: error });
			expect(await call(link, "next call")).toMatchObject({ content: [{ text: "legacy" }] });
			await next.connect();
			expect(await call(next, "new link")).toMatchObject({ content: [{ text: "legacy" }] });

			const calls = seen.filter(entry => entry.body.method === "tools/call");
			expect(calls.map(entry => paramsOf(entry).arguments)).toEqual([
				{ message: "failed call" },
				{ message: "next call" },
				{ message: "new link" },
			]);
			expect(seen.filter(entry => entry.body.method === "server/discover")).toHaveLength(2);
			expect(seen.filter(entry => entry.body.method === "initialize")).toHaveLength(3);
		} finally {
			await link.close();
			await next.close();
			await host.dispose();
		}
	});

	it.each(["remains modern", "fails"] as const)("keeps the original attachment when a re-probe %s", async outcome => {
		const error = { code: -32022, message: "Original failure", data: { supported: ["2027-01-01"] } };
		const backgroundDiscover = Promise.withResolvers<void>();
		let discoveries = 0;
		const { url, seen } = serve(async ({ body }) => {
			if (body.method === "ping") {
				await backgroundDiscover.promise;
				return rpcError(400, body.id, error.code, error.message, error.data);
			}
			if (body.method === "server/discover" && ++discoveries === 1) {
				backgroundDiscover.resolve();
				return json(body.id, { supportedVersions: [MCP_PROTOCOL_VERSION], capabilities: {} });
			}
			return outcome === "fails"
				? new Response(null, { status: 500 })
				: rpcError(400, body.id, -32022, "Probe rejected", error.data);
		});
		const spec = httpSpec(url);
		const store = McpStore.memory();
		store.setEra(mcpPublicIdentity(spec), "modern");
		const host = new LocalMcpHost({ store, upstreams: mcpUpstreams });
		const link = hostLink(host, spec);
		let reattachments = 0;
		link.onReattach = () => {
			reattachments++;
		};
		try {
			await link.connect();
			await expect(link.request("ping")).rejects.toMatchObject({ rpc: error });
			expect(seen.map(entry => entry.body.method).sort()).toEqual(["ping", "server/discover", "server/discover"]);
			expect(link.connected).toBe(true);
			expect(reattachments).toBe(0);
		} finally {
			await link.close();
			await host.dispose();
		}
	});
});

describe("handshake-era Streamable HTTP session", () => {
	it("opens the session in the order servers require: initialize, initialized, then the GET stream", async () => {
		// Servers reject session traffic, the GET included, that precedes the initialized notification.
		const { url, seen } = serveLegacy(() => new Response(null, { status: 404 }));

		await legacyPeer(url);

		expect(seen.map(entry => entry.body.method ?? entry.method)).toEqual([
			"initialize",
			"notifications/initialized",
			"GET",
		]);
	});

	it("sends no protocol version before one is negotiated and the negotiated one afterwards, whatever is configured", async () => {
		// A server that only knows an older revision may reject a version header on initialize.
		const { url, seen } = serveLegacy(({ body }) => json(body.id, { tools: [] }));
		const peer = await legacyPeer(url, { headers: { "MCP-Protocol-Version": "1999-01-01" } });

		await peer.request("tools/list", { _meta: requestMeta() });

		const versionSentWith = (method: string) =>
			seen.find(entry => entry.body.method === method)?.headers.get("MCP-Protocol-Version");
		expect(versionSentWith("initialize")).toBeNull();
		expect(versionSentWith("tools/list")).toBe("2025-11-25");
	});

	it("gives up on a GET stream that never answers when the start is aborted, even without a bound", async () => {
		const asked = Promise.withResolvers<void>();
		const { url } = serveLegacy(() => new Response(null, { status: 404 }), {
			listener: () => {
				asked.resolve();
				// Never answered: with the bound disabled only the caller's signal can end the start.
				return Promise.withResolvers<Response>().promise;
			},
		});
		const caller = new AbortController();
		const starting = rejectionOf(
			mcpUpstreams.start({ ...httpSpec(url), timeoutMs: 0 }, "legacy", realDeps(), caller.signal),
		);
		await asked.promise;

		caller.abort(new Error("nobody is waiting"));

		expect(await withTimeout(starting, SETTLE_MS, "the start ignored the abort")).toBeInstanceOf(MCPTransportError);
	});

	it("delivers only well-formed progress that precedes the result of an SSE response", async () => {
		const { url } = serveLegacy(entry => {
			const token = progressTokenOf(entry);
			const rest = { total: 3, message: "fetching" };
			return new Response(
				// An amount that is not a finite number once parsed, then one batch: a foreign
				// token, a non-numeric amount, real progress, the result, and progress after it.
				`data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":${JSON.stringify(token)},"progress":1e309}}\n\n` +
					`data: ${JSON.stringify([
						progressFrame(String(token), 99, rest),
						progressFrame(token, "invalid", rest),
						progressFrame(token, 1, rest),
						{ jsonrpc: "2.0", id: entry.body.id, result: { done: true } },
						progressFrame(token, 2, rest),
					])}\n\n`,
				SSE,
			);
		});
		const peer = await legacyPeer(url);
		const progress: Record<string, unknown>[] = [];

		const result = await peer.request(
			"tools/call",
			{ name: "search", arguments: {}, _meta: requestMeta() },
			{ onProgress: update => progress.push(update) },
		);

		expect(result).toEqual({ done: true, resultType: "complete" });
		expect(progress).toEqual([{ progress: 1, total: 3, message: "fetching" }]);
	});

	it("delivers progress arriving on the GET stream while its POST is pending, and none after it settled", async () => {
		const stream = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
		const release = Promise.withResolvers<void>();
		const send = async (frame: Record<string, unknown>) =>
			(await stream.promise).enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
		let token: unknown;
		const { url } = serveLegacy(
			async entry => {
				token = progressTokenOf(entry);
				await send(progressFrame(token, 1));
				await release.promise;
				return Response.json({ jsonrpc: "2.0", id: entry.body.id, result: {} });
			},
			{
				capabilities: { tools: { listChanged: true } },
				listener: () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode(": connected\n\n"));
								stream.resolve(controller);
							},
						}),
						SSE,
					),
			},
		);
		const peer = await legacyPeer(url);
		const listChanged = Promise.withResolvers<void>();
		const subscription = await peer.listen({ toolsListChanged: true }, requestMeta(), () => listChanged.resolve());
		const arrived = Promise.withResolvers<void>();
		const progress: Record<string, unknown>[] = [];

		const pending = peer.request(
			"tools/call",
			{ name: "slow", arguments: {}, _meta: requestMeta() },
			{
				onProgress: update => {
					progress.push(update);
					arrived.resolve();
				},
			},
		);
		// The server holds the POST until released, so this progress came while it was pending.
		await arrived.promise;
		release.resolve();
		await pending;
		await send(progressFrame(token, 2));
		// The list change is behind the late progress on the same stream.
		await send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		await listChanged.promise;

		expect(progress).toEqual([{ progress: 1 }]);
		subscription.close();
	});
});

describe("handshake-era Streamable HTTP failures", () => {
	it("retires the peer when the server no longer knows its session and offers the refused request for retry", async () => {
		const { url, seen } = serveLegacy(() => new Response("Session not found", { status: 404 }));
		const peer = await legacyPeer(url);

		const failure = await rejectionOf(peer.request("tools/list", { _meta: requestMeta() }));

		expect(failure).toBeInstanceOf(MCPTransportError);
		// The server refused the request outright, so sending it again on a new session is safe.
		expect(failure).toMatchObject({ failure: "http_status", code: 404, retryable: true });
		expect(await withTimeout(peer.closed, SETTLE_MS, "the peer outlived its session")).toEqual({ stderr: "" });
		expect(seen.find(entry => entry.body.method === "tools/list")?.headers.get("Mcp-Session-Id")).toBe("session-1");
		// The session is gone on the server: there is nothing left to end with DELETE.
		expect(seen.some(entry => entry.method === "DELETE")).toBe(false);
	});

	it("keeps an upstream without a session open across a 404, which then says nothing about a session", async () => {
		const { url } = serve(() => new Response("Not here", { status: 404 }));
		const upstream = await legacyUpstream(url);
		let closes = 0;
		upstream.onClose = () => closes++;

		expect(await rejectionOf(upstream.request("tools/list"))).toMatchObject({ failure: "http_status", code: 404 });
		await Bun.sleep(0);

		expect(upstream.connected).toBe(true);
		expect(closes).toBe(0);
	});

	it.each<[string, () => string, Record<string, unknown>]>([
		[
			"a JSON body cut short as not replayable",
			() =>
				listen({
					data(socket) {
						socket.end(
							'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n{"jsonrpc":"2.0",',
						);
					},
				}),
			{ stage: "decode", retryable: false },
		],
		[
			"a connection reset after the request was sent as not replayable",
			() => listen({ open: socket => void socket.end(), data() {} }),
			{ stage: "send", failure: "reset", retryable: false, code: "ECONNRESET" },
		],
		[
			"a refused connection as replayable: the server never saw the request",
			() => {
				const unused = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
				unused.stop(true);
				return `http://127.0.0.1:${unused.port}/mcp`;
			},
			{ stage: "connect", failure: "connect", retryable: true },
		],
		[
			"a body that is not JSON-RPC as a malformed response",
			() => serve(() => new Response("{not-json", { headers: { "Content-Type": "application/json" } })).url,
			{ stage: "decode", failure: "malformed_response", retryable: false },
		],
	])("classifies %s", async (_label, url, expected) => {
		const error = await rejectionOf((await legacyUpstream(url())).request("tools/list"));

		expect(error).toBeInstanceOf(MCPTransportError);
		expect(error).toMatchObject({ transport: "http", ...expected });
		// Without the runtime's fetch advice.
		expect((error as Error).message).not.toContain("verbose");
	});

	it("keeps a server error's data bounded and redacted, and the trace id of its response", async () => {
		const { url } = serve(({ body }) =>
			Response.json(
				{
					jsonrpc: "2.0",
					id: body.id,
					error: {
						code: -32042,
						message: "upstream rejected the call",
						data: { detail: "x".repeat(3_000), token: "server-secret", traceId: "data-trace" },
					},
				},
				{ headers: { "X-Request-Id": "request-abc123" } },
			),
		);
		const upstream = await legacyUpstream(url);

		const error = await rejectionOf(upstream.request("tools/list"));

		expect(error).toBeInstanceOf(MCPTransportError);
		if (!(error instanceof MCPTransportError)) return;
		expect(error).toMatchObject({
			transport: "http",
			stage: "protocol",
			failure: "json_rpc",
			retryable: false,
			code: -32042,
			traceId: "request-abc123",
		});
		expect(error.data?.length).toBeLessThanOrEqual(2_000);
		expect(error.data).toContain("[redacted]");
		expect(error.data).not.toContain("server-secret");
	});
});

describe("handshake-era Streamable HTTP waits", () => {
	// Requests have no deadline here: the caller's signal and close() are all that end a wait.
	const never = (): Promise<Response> => Promise.withResolvers<Response>().promise;
	const WAITS: Record<string, () => Response | Promise<Response>> = {
		"for the response headers": never,
		"for the rest of a JSON body": () =>
			stalled('{"jsonrpc":"2.0","id":"', { headers: { "Content-Type": "application/json" } }),
		"for the next event of an SSE body": () => stalled(": accepted\n\n", SSE),
	};

	for (const wait in WAITS) {
		it(`ends a wait ${wait} with the caller's abort reason`, async () => {
			const received = Promise.withResolvers<void>();
			const { url } = serve(() => {
				received.resolve();
				return WAITS[wait]();
			});
			const upstream = await legacyUpstream(url, { timeoutMs: 0 });
			const waiting = WAITS[wait] === never ? received.promise : responseHead();
			const caller = new AbortController();
			const fetched = observeFetches();
			const reason = new Error("caller gave up");
			const outcome = rejectionOf(upstream.request("tools/call", undefined, { signal: caller.signal }));
<<<<<<< HEAD
			await waiting;
||||||| 571236a1085b
			await received.promise;
			// Real sockets: one turn of the event loop lets the response head reach the client.
			await Bun.sleep(10);
=======
			await received.promise;
			const post = await fetched(0);
			if (wait.includes("JSON")) await post.bodyRead;
			else if (wait.includes("SSE")) await post.headers;
>>>>>>> 899836acd5f0

			caller.abort(reason);

			expect(await outcome).toBe(reason);
		});

		it(`ends a wait ${wait} as an expected cleanup when the upstream closes`, async () => {
			const received = Promise.withResolvers<void>();
			const { url } = serve(() => {
				received.resolve();
				return WAITS[wait]();
			});
			const upstream = await legacyUpstream(url, { timeoutMs: 0 });
<<<<<<< HEAD
			const waiting = WAITS[wait] === never ? received.promise : responseHead();
||||||| 571236a1085b
=======
			const fetched = observeFetches();
>>>>>>> 899836acd5f0
			const outcome = rejectionOf(upstream.request("tools/call"));
<<<<<<< HEAD
			await waiting;
||||||| 571236a1085b
			await received.promise;
			await Bun.sleep(10);
=======
			await received.promise;
			const post = await fetched(0);
			if (wait.includes("JSON")) await post.bodyRead;
			else if (wait.includes("SSE")) await post.headers;
>>>>>>> 899836acd5f0

			await upstream.close();

			const error = await outcome;
			expect(error).toMatchObject({ name: "AbortError" });
			expect(postmortem.isExpectedCleanupError(error)).toBe(true);
		});
	}

	it("observes the rejection of an aborted request its caller abandoned", async () => {
		const received = Promise.withResolvers<void>();
		const { url } = serve(() => {
			received.resolve();
			return stalled("", SSE);
		});
		const upstream = await legacyUpstream(url, { timeoutMs: 0 });
		const caller = new AbortController();
		const tracker = trackUnhandled();
		try {
			void upstream.request("tools/list", undefined, { signal: caller.signal });
			await received.promise;
			caller.abort();
			// One macrotask for a rejection nobody observed to be reported.
			await nextTask();

			expect(tracker.capture()).toEqual([]);
		} finally {
			tracker.release();
		}
	});

	it("bounds a notification by the spec's timeout, the error body included", async () => {
		const { url } = serve(() => stalled("partial failure body", { status: 500 }));
		const upstream = await legacyUpstream(url, { timeoutMs: 50 });
		const fetched = observeFetches();
		vi.useFakeTimers();
		const notification = rejectionOf(upstream.notify("notifications/initialized"));
		const post = await fetched(0);
		await post.bodyRead;
		vi.advanceTimersByTime(50);
		expect(post.signal?.aborted).toBe(true);
		const error = await notification;

		expect(error).toMatchObject({ transport: "http", failure: "timeout", message: "Notify timeout after 50ms" });
	});

	/** An SSE response that sends `first` at once and one progress notification when `more` settles. */
	function twoPartStream(first: string, more: Promise<void>): Response {
		return new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(first));
					void more.then(() => {
						try {
							controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","method":"notifications/message"}\n\n'));
							controller.close();
						} catch {
							// The client dropped the stream: the failure this fixture exists to show.
						}
					});
				},
			}),
			SSE,
		);
	}

	it("keeps reading a response stream for server messages after its caller, already answered, aborts", async () => {
		const more = Promise.withResolvers<void>();
		const { url } = serve(({ body }) =>
			twoPartStream(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} })}\n\n`, more.promise),
		);
		const upstream = await legacyUpstream(url);
		const delivered = Promise.withResolvers<string>();
		upstream.onNotification = method => delivered.resolve(method);
		const caller = new AbortController();

		await upstream.request("tools/list", undefined, { signal: caller.signal });
		caller.abort();
		more.resolve();

		expect(await delivered.promise).toBe("notifications/message");
	});

	it("keeps reading a notification's response stream past the bound that covered sending it", async () => {
		const more = Promise.withResolvers<void>();
		const { url } = serve(() => twoPartStream(": accepted\n\n", more.promise));
		const timeoutMs = 1_000;
		const upstream = await legacyUpstream(url, { timeoutMs });
		const delivered = Promise.withResolvers<string>();
		upstream.onNotification = method => delivered.resolve(method);
		vi.useFakeTimers();

<<<<<<< HEAD
		// The socket is real, the bound's clock is not: sending cannot outrun it, and it passes before the server
		// speaks again.
		vi.useFakeTimers();
		try {
			await upstream.notify("notifications/initialized");
			vi.advanceTimersByTime(timeoutMs + 1);
		} finally {
			vi.useRealTimers();
		}
||||||| 571236a1085b
		await upstream.notify("notifications/initialized");
		// The bound is a real timer on a real socket; let it pass before the server speaks again.
		await Bun.sleep(120);
=======
		await upstream.notify("notifications/initialized");
		vi.advanceTimersByTime(100);
>>>>>>> 899836acd5f0
		more.resolve();

		expect(await delivered.promise).toBe("notifications/message");
	});
});

describe("handshake-era Streamable HTTP resumption", () => {
	const RESUMED = { tools: [{ name: "resumed", inputSchema: { type: "object" } }] };

	/** A POST answered by a stream that names an event id and ends; `resume` answers the GETs that follow. */
	function serveResumable(retryMs: number, resume: (seen: Seen, request: Request) => Response) {
		return serve((entry, request) =>
			entry.method === "POST"
				? new Response(`id: stream-1\nretry: ${retryMs}\ndata:\n\n`, SSE)
				: resume(entry, request),
		);
	}

	it("resumes a response stream the server closed with Last-Event-ID, after the delay the server asked for", async () => {
		const times: number[] = [];
		const { url, seen } = serveResumable(20, () => {
			times.push(performance.now());
			return new Response(
				`id: stream-2\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: seen[0].body.id, result: RESUMED })}\n\n`,
				SSE,
			);
		});
		const upstream = await legacyUpstream(url);
		upstream.setProtocolVersion("2025-11-25");
		const sentAt = performance.now();

		expect(await upstream.request<unknown>("tools/list")).toEqual(RESUMED);

		expect(methodsOf(seen)).toEqual(["POST", "GET"]);
		expect(seen[1].headers.get("Last-Event-ID")).toBe("stream-1");
		expect(seen[1].headers.get("MCP-Protocol-Version")).toBe("2025-11-25");
		expect(times[0] - sentAt).toBeGreaterThanOrEqual(15);
	});

	it("fails a refused resume as a lost answer, never as the auth failure that would replay the POST", async () => {
		// The server accepted the POST; a 401 status on this error would make the session refresh and send it again.
		const { url, seen } = serveResumable(0, () => new Response("expired", { status: 401 }));
		const upstream = await legacyUpstream(url, { headers: { Authorization: "Bearer stale" } });

		const error = await rejectionOf(upstream.request("tools/call"));

		expect(error).toMatchObject({
			transport: "http",
			stage: "receive",
			failure: "eof",
			retryable: false,
			code: undefined,
			message: "HTTP 401 resuming MCP SSE stream: expired",
		});
		expect(methodsOf(seen)).toEqual(["POST", "GET"]);
	});

	it("ends a resume whose error body stalls with the caller's abort reason, without another POST", async () => {
		const { url, seen } = serveResumable(0, () => stalled("unavailable", { status: 503 }));
		const upstream = await legacyUpstream(url, { timeoutMs: 0 });
		// The POST's stream is the first response; the refused resume is the second.
		const refused = responseHead(2);
		const caller = new AbortController();
		const fetched = observeFetches();
		const reason = new Error("caller gave up");
		const outcome = rejectionOf(upstream.request("tools/call", undefined, { signal: caller.signal }));
<<<<<<< HEAD
		await refused;
||||||| 571236a1085b
		await resumed.promise;
		await Bun.sleep(10);
=======
		await resumed.promise;
		await (
			await fetched(1)
		).bodyRead;
>>>>>>> 899836acd5f0

		caller.abort(reason);

		expect(await outcome).toBe(reason);
		expect(methodsOf(seen)).toEqual(["POST", "GET"]);
	});

	it("fails an accepted stream that ends with neither an answer nor an event id as not replayable", async () => {
		const { url, seen } = serve(() => new Response("", SSE));
		const upstream = await legacyUpstream(url);

		expect(await rejectionOf(upstream.request("tools/call"))).toMatchObject({
			transport: "http",
			stage: "receive",
			failure: "eof",
			retryable: false,
		});
		expect(methodsOf(seen)).toEqual(["POST"]);
	});

	it("resumes the GET stream of a polling server with Last-Event-ID instead of reporting the session lost", async () => {
		const { url, seen } = serve(() => {
			if (seen.length === 1) {
				// One notification with an event id, then the physical connection ends.
				return new Response(
					'id: poll-1\nretry: 10\ndata: {"jsonrpc":"2.0","method":"notifications/first"}\n\n',
					SSE,
				);
			}
			return stalled('id: poll-2\ndata: {"jsonrpc":"2.0","method":"notifications/second"}\n\n', SSE);
		});
		// No bound: the stream's startup window scales with it and is not the subject.
		const upstream = await legacyUpstream(url, { timeoutMs: 0 });
		const methods: string[] = [];
		const second = Promise.withResolvers<void>();
		upstream.onNotification = method => {
			methods.push(method);
			if (methods.length === 2) second.resolve();
		};
		upstream.onError = error => second.reject(error);
		upstream.onClose = () => second.reject(new Error("the stream was reported closed before it resumed"));

		await upstream.startSSEListener();
		await withTimeout(second.promise, SETTLE_MS, "the stream never resumed");

		expect(methods).toEqual(["notifications/first", "notifications/second"]);
		expect(seen.map(entry => entry.headers.get("Last-Event-ID"))).toEqual([null, "poll-1"]);
	});
});

describe("handshake-era Streamable HTTP GET listener", () => {
	it("opens a fresh GET for an established listener with no cursor", async () => {
		const { url, seen } = serve(() =>
			seen.length === 1
				? new Response("retry: 10\n\n", SSE)
				: stalled('data: {"jsonrpc":"2.0","method":"notifications/second"}\n\n', SSE),
		);
		const upstream = await legacyUpstream(url, { timeoutMs: 0 });
		const notification = Promise.withResolvers<string>();
		upstream.onNotification = notification.resolve;

		await upstream.startSSEListener();

		expect(await withTimeout(notification.promise, SETTLE_MS, "the listener never reopened")).toBe(
			"notifications/second",
		);
		expect(methodsOf(seen)).toEqual(["GET", "GET"]);
		expect(seen[1].headers.has("Last-Event-ID")).toBe(false);
		await withTimeout(upstream.close(), SETTLE_MS, "the replacement listener outlived close");
	});

	it("stops reopening a listener that repeatedly closes without messages", async () => {
		const retryPause = vi.spyOn(piUtils, "sleepLong").mockResolvedValue();
		const fourth = Promise.withResolvers<void>();
		const { url, seen } = serve(() => {
			if (seen.length === 4) fourth.resolve();
			return seen.length <= 4 ? new Response("retry: 10\n\n", SSE) : stalled(": open\n\n", SSE);
		});
		const upstream = await legacyUpstream(url, { timeoutMs: 0 });

		await upstream.startSSEListener();
		await withTimeout(fourth.promise, SETTLE_MS, "the listener never reached its retry budget");

		// Starting a listener does nothing while the old one still runs, so the fifth GET is either its retry, which
		// pauses first, or the new listener, which shows the old one gave up.
		while (seen.length === 4) {
			await upstream.startSSEListener();
			await scheduler.yield();
		}
		expect(retryPause).toHaveBeenCalledTimes(3);
		expect(methodsOf(seen)).toEqual(["GET", "GET", "GET", "GET", "GET"]);
	});

	it("keeps polling a server that primes each listener with an event id and closes it", async () => {
		const sixth = Promise.withResolvers<void>();
		let id = 0;
		const { url, seen } = serve(() => {
			if (seen.length === 6) sixth.resolve();
			return new Response(`id: ${++id}\nretry: 10\ndata:\n\n`, SSE);
		});
		const upstream = await legacyUpstream(url, { timeoutMs: 0 });

		await upstream.startSSEListener();

		await withTimeout(sixth.promise, SETTLE_MS, "the listener stopped polling a live server");
		await upstream.close();
	});

	it.each<[string, () => Response]>([
		// Not spec-compliant (a server without a listener should answer 405), but other clients tolerate it.
		["answers 200 with a JSON body", () => Response.json({ name: "asp", status: "ok" })],
		["refuses GET", () => new Response(null, { status: 405 })],
	])("keeps the session when the server %s", async (_label, listener) => {
		const { url, seen } = serve(entry => (entry.method === "GET" ? listener() : json(entry.body.id, { tools: [] })));
		const upstream = await legacyUpstream(url);
		let closes = 0;
		upstream.onClose = () => closes++;

		await upstream.startSSEListener();
		// A full round trip outlasts reading the already-delivered GET body to its end.
		expect(await upstream.request<unknown>("tools/list")).toEqual({ resultType: "complete", tools: [] });
		expect(await upstream.request<unknown>("tools/list")).toEqual({ resultType: "complete", tools: [] });

		expect(closes).toBe(0);
		expect(upstream.connected).toBe(true);
		expect(methodsOf(seen)).toEqual(["GET", "POST", "POST"]);
	});
});

describe("HostLink deadlines through real handshake-era HTTP", () => {
	it.each(["a JSON body", "delayed SSE headers and body", "a resumed HTTP error body"] as const)(
		"keeps one session deadline across %s and aborts the fetch without replaying the POST",
		async phase => {
			const received = Promise.withResolvers<void>();
			const sendHeaders = Promise.withResolvers<void>();
			let accepted = false;
			const { url, seen } = serveLegacy(
				async ({ body }) => {
					if (body.method !== "tools/list") return json(body.id, {});
					received.resolve();
					await sendHeaders.promise;
					accepted = true;
					if (phase === "a JSON body") {
						return stalled('{"jsonrpc":"2.0","id":', { headers: { "Content-Type": "application/json" } });
					}
					return phase === "a resumed HTTP error body"
						? new Response("id: stream-1\nretry: 0\ndata:\n\n", SSE)
						: stalled(": accepted\n\n", SSE);
				},
				{
					listener: () =>
						accepted && phase === "a resumed HTTP error body"
							? stalled("unavailable", { status: 503 })
							: new Response(null, { status: 405 }),
				},
			);
			// The binding has no timeout: only the session's deadline can end the real HTTP read.
			const spec = { ...httpSpec(url), timeoutMs: 0 };
			const store = McpStore.memory();
			store.setEra(mcpPublicIdentity(spec), "legacy");
			const host = new LocalMcpHost({ store, upstreams: mcpUpstreams });
			const warm = hostLink(host, spec, "deadline", 0);
			const link = hostLink(host, spec, "deadline", 50);
			const savedTimeout = Bun.env.OMP_MCP_TIMEOUT_MS;
			delete Bun.env.OMP_MCP_TIMEOUT_MS;
			try {
				// Start the shared upstream without measuring cold startup against the test deadline.
				await warm.connect();
				await warm.request("ping");
				await link.connect();
				const fetched = observeFetches();
				vi.useFakeTimers();
				// The deadline counts from the request's start on the fake clock; the boundary below is measured from it.
				const startedAt = Date.now();
				let settled = false;
				const outcome = rejectionOf(link.request("tools/list")).finally(() => {
					settled = true;
				});
				const post = await fetched(0);
				await received.promise;
				const spentBeforeHeaders = phase === "a JSON body" ? 0 : 30;
				vi.advanceTimersByTime(spentBeforeHeaders);
				sendHeaders.resolve();
				let reading = post;
				if (phase === "a JSON body") await post.bodyRead;
				else {
					await post.headers;
					if (phase === "a resumed HTTP error body") {
						reading = await fetched(1);
						await reading.bodyRead;
					} else await nextTask();
				}
				const signal = reading.signal;
				if (!signal) throw new Error("the HTTP read has no cancellation signal");
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });

				vi.advanceTimersByTime(startedAt + 50 - 1 - Date.now());
				await nextTask();
				expect(settled).toBe(false);
				expect(signal.aborted).toBe(false);
				vi.advanceTimersByTime(1);

				expect(await outcome).toMatchObject({
					transport: "http",
					stage: "receive",
					failure: "timeout",
					retryable: false,
					message: "Request timeout after 50ms",
				});
				await aborted.promise;
				expect(signal.aborted).toBe(true);
				expect(seen.filter(entry => entry.body.method === "tools/list")).toHaveLength(1);
				if (phase === "a resumed HTTP error body") {
					expect(seen.find(entry => entry.headers.has("Last-Event-ID"))?.headers.get("Last-Event-ID")).toBe(
						"stream-1",
					);
				}
			} finally {
				sendHeaders.resolve();
				vi.useRealTimers();
				if (savedTimeout === undefined) delete Bun.env.OMP_MCP_TIMEOUT_MS;
				else Bun.env.OMP_MCP_TIMEOUT_MS = savedTimeout;
				await link.close();
				await warm.close();
				await host.dispose();
			}
		},
	);
});

describe("HostLink resume credentials through real handshake-era HTTP", () => {
	const RESUMED = { tools: [{ name: "resumed", inputSchema: { type: "object" } }] };
	const STALE = { Authorization: "Bearer stale" };
	/** A `tools/list` result as the host's legacy adapter completes it. */
	type LegacyToolsList = typeof RESUMED & { resultType: string; ttlMs: number; cacheScope: string };
	const FRESH = { Authorization: "Bearer fresh" };
	const hosts: LocalMcpHost[] = [];
	const links: HostLink[] = [];

	afterEach(async () => {
		for (const link of links.splice(0)) await link.close();
		for (const host of hosts.splice(0)) await host.dispose();
	});

	/** Answers the POST of request `id` with a stream that names `stream-1` and ends before the result. */
	type Cut = (id: unknown, retryMs?: number) => Response;

	/**
	 * A handshake-era server whose POSTs `respond` answers. A GET resuming the
	 * stream it last cut gets `RESUMED` only when it carries `accepted`, and 401
	 * otherwise: the token expired after the POST was accepted.
	 */
	function serveExpiring(
		respond: (seen: Seen, cut: Cut) => Response | Promise<Response>,
		accepted: string | null = FRESH.Authorization,
		status: 401 | 403 = 401,
	): { url: string; seen: Seen[] } {
		let cutId: unknown;
		const cut: Cut = (id, retryMs = 10) => {
			cutId = id;
			return new Response(`id: stream-1\nretry: ${retryMs}\ndata:\n\n`, SSE);
		};
		const listener = (entry: Seen): Response => {
			if (!entry.headers.has("Last-Event-ID")) return new Response(null, { status: 405 });
			if (entry.headers.get("Authorization") !== accepted) return new Response("expired", { status });
			const answer = { jsonrpc: "2.0", id: cutId, result: RESUMED };
			return new Response(`id: stream-2\ndata: ${JSON.stringify(answer)}\n\n`, SSE);
		};
		return serveLegacy(entry => respond(entry, cut), { listener });
	}

	/** A `respond` for {@link serveExpiring} that cuts the stream of each `method` request and answers the rest. */
	function cutting(method: string): (seen: Seen, cut: Cut) => Response {
		return ({ body }, cut) => (body.method === method ? cut(body.id) : json(body.id, {}));
	}

	const resumesOf = (seen: Seen[]) => seen.filter(entry => entry.headers.has("Last-Event-ID"));
	const postsOf = (seen: Seen[], method: string) => seen.filter(entry => entry.body.method === method);

	/** A local host that already knows the server of `spec` as handshake-era. */
	function legacyHost(spec: McpRemoteSpec, store = McpStore.memory()): LocalMcpHost {
		store.setEra(mcpPublicIdentity(spec), "legacy");
		const host = new LocalMcpHost({ store, upstreams: mcpUpstreams });
		hosts.push(host);
		return host;
	}

	/**
	 * `host` as a link reaches it, calling `arrived` right after the link
	 * handled a line from the host that contains `text`. Bytes pass unchanged.
	 */
	function observingAccess(host: LocalMcpHost, text: string, arrived: () => void): McpHostAccess {
		const decoder = new TextDecoder();
		return {
			shared: host.shared,
			resolve: (spec, signal) => host.resolve(spec, signal),
			onReconnect: () => host.onReconnect(),
			attach: async (request, signal) => {
				const { tunnel, release } = await host.attach(request, signal);
				const start: McpTunnel["start"] = (onData, onClose) => {
					tunnel.start(chunk => {
						onData(chunk);
						if (decoder.decode(chunk).includes(text)) arrived();
					}, onClose);
				};
				return {
					release,
					tunnel: {
						send: data => tunnel.send(data),
						drained: () => tunnel.drained(),
						close: () => tunnel.close(),
						start,
					},
				};
			},
		};
	}

	/** A link of `host` whose refresh hook counts its calls and answers `refresh()`. */
	function refreshingLink(
		host: McpHostAccess,
		spec: McpRemoteSpec,
		refresh: () => Promise<Record<string, string> | null> = async () => FRESH,
		timeout = 0,
	): { link: HostLink; refreshes: number } {
		const link = hostLink(host, spec, "resume", timeout);
		links.push(link);
		const session = { link, refreshes: 0 };
		link.onAuthError = () => {
			session.refreshes++;
			return refresh();
		};
		return session;
	}

	it("refreshes auth on a 401 resume GET without replaying the POST", async () => {
		const { url, seen } = serveExpiring(cutting("tools/list"));
		const spec = httpSpec(url, STALE);
		const session = refreshingLink(legacyHost(spec), spec);
		await session.link.connect();

		const result = await session.link.request<LegacyToolsList>("tools/list");

		expect(result).toEqual({
			...RESUMED,
			resultType: "complete",
			ttlMs: MCP_LEGACY_TTL_MS,
			cacheScope: "private",
		});
		// One POST only: replaying it after the server accepted the request
		// could double-execute a state-changing tool.
		expect(postsOf(seen, "tools/list")).toHaveLength(1);
		const resumes = resumesOf(seen);
		expect(resumes).toHaveLength(2);
		expect(resumes.map(entry => entry.headers.get("Authorization"))).toEqual(["Bearer stale", "Bearer fresh"]);
		// The same cursor, session and negotiated version: the GET is resent, nothing else.
		for (const entry of resumes) {
			expect(entry.headers.get("Last-Event-ID")).toBe("stream-1");
			expect(entry.headers.get("Mcp-Session-Id")).toBe("session-1");
			expect(entry.headers.get("MCP-Protocol-Version")).toBe("2025-11-25");
		}
		expect(session.refreshes).toBe(1);

		// The session keeps the fresh credentials for what it sends next.
		await session.link.request("tools/call", { name: "after", arguments: {} });
		expect(postsOf(seen, "tools/call")[0].headers.get("Authorization")).toBe("Bearer fresh");
		expect(session.link.spec).toMatchObject({ headers: FRESH });
		expect(session.refreshes).toBe(1);
		expect(postsOf(seen, "tools/list")).toHaveLength(1);
	});

	it("never replays the POST when a resume GET stays unauthorized", async () => {
		const { url, seen } = serveExpiring(cutting("tools/call"), null);
		const spec = httpSpec(url, STALE);
		// A live refresh would tempt the session to send the request again if
		// the accepted request's failure read as an auth failure.
		const session = refreshingLink(legacyHost(spec), spec);
		await session.link.connect();

		const error = await rejectionOf(session.link.request("tools/call", { name: "deploy", arguments: {} }));

		expect(error).toMatchObject({ failure: "eof", retryable: false, code: undefined });
		// The server accepted the POST once; auth refresh happens inside the
		// resume GET only, and the originating POST is never replayed.
		expect(postsOf(seen, "tools/call")).toHaveLength(1);
		expect(resumesOf(seen)).toHaveLength(2);
		expect(session.refreshes).toBe(1);
	});

	it("bounds resumed-stream auth refresh by the original request deadline", async () => {
		// The deadline runs from the POST, not from the resume: part of it passes before the server
		// accepts the request, and the rest runs out while the auth refresh is pending.
		const spentBeforeAcceptMs = 30;
		const postReceived = Promise.withResolvers<void>();
		const acceptPost = Promise.withResolvers<void>();
		const refreshStarted = Promise.withResolvers<void>();
		const refresh = Promise.withResolvers<Record<string, string> | null>();
		const { url, seen } = serveExpiring(async ({ body }, cut) => {
			if (body.method !== "tools/call") return json(body.id, {});
			postReceived.resolve();
			await acceptPost.promise;
			return cut(body.id, 0);
		});
		// The binding has no timeout: only the session's deadline can end the waits.
		const spec = { ...httpSpec(url, STALE), timeoutMs: 0 };
		const host = legacyHost(spec);
		const warm = hostLink(host, spec, "resume", 0);
		links.push(warm);
		const startRefresh = () => {
			refreshStarted.resolve();
			return refresh.promise;
		};
		const { link } = refreshingLink(host, spec, startRefresh, 50);
		const savedTimeout = Bun.env.OMP_MCP_TIMEOUT_MS;
		delete Bun.env.OMP_MCP_TIMEOUT_MS;
		try {
			// Start the shared upstream without measuring cold startup against the deadline.
			await warm.connect();
			await warm.request("ping");
			await link.connect();
			const fetched = observeFetches();
			vi.useFakeTimers();
			const startedAt = Date.now();
			let settled = false;
			const request = rejectionOf(link.request("tools/call", { name: "deploy", arguments: {} })).finally(() => {
				settled = true;
			});
			await postReceived.promise;
			vi.advanceTimersByTime(spentBeforeAcceptMs);
			acceptPost.resolve();
			await refreshStarted.promise;
			const resume = await fetched(1);
			const signal = resume.signal;
			if (!signal) throw new Error("the resume GET has no cancellation signal");
			const aborted = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			// Stop 1 ms short of the deadline, measured on the fake clock from the request start.
			vi.advanceTimersByTime(startedAt + 50 - 1 - Date.now());
			await nextTask();
			expect(settled).toBe(false);
			expect(signal.aborted).toBe(false);
			vi.advanceTimersByTime(1);
			// The refresh answers only after the deadline: a link that waited for
			// it instead of the deadline reports the failed refresh, not the timeout.
			refresh.resolve(null);

			expect(await request).toMatchObject({ failure: "timeout", retryable: false });
			// The cancellation crosses the tunnel to the host before it aborts the resume.
			await aborted.promise;
			expect(signal.aborted).toBe(true);
			expect(postsOf(seen, "tools/call")).toHaveLength(1);
		} finally {
			acceptPost.resolve();
			refresh.resolve(null);
			vi.useRealTimers();
			if (savedTimeout === undefined) delete Bun.env.OMP_MCP_TIMEOUT_MS;
			else Bun.env.OMP_MCP_TIMEOUT_MS = savedTimeout;
		}
	});

	it.each(["abort", "close"] as const)(
		"ends a pending resume refresh on %s and drops the credentials that come late",
		async ending => {
			const refreshStarted = Promise.withResolvers<void>();
			const refresh = Promise.withResolvers<Record<string, string> | null>();
			const { url, seen } = serveExpiring(cutting("tools/call"));
			const spec = httpSpec(url, STALE);
			const startRefresh = () => {
				refreshStarted.resolve();
				return refresh.promise;
			};
			const session = refreshingLink(legacyHost(spec), spec, startRefresh);
			await session.link.connect();
			await session.link.request("ping");
			const fetched = observeFetches();
			const caller = new AbortController();
			const reason = new Error("caller gave up");
			const request = rejectionOf(
				session.link.request("tools/call", { name: "deploy", arguments: {} }, { signal: caller.signal }),
			);
			await refreshStarted.promise;
			const signal = (await fetched(1)).signal;
			if (!signal) throw new Error("the resume GET has no cancellation signal");
			const aborted = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });

			if (ending === "abort") caller.abort(reason);
			else await session.link.close();

			if (ending === "abort") expect(await request).toBe(reason);
			else expect(await request).toMatchObject({ failure: "closed", message: "Transport closed" });
			await aborted.promise;
			refresh.resolve(FRESH);
			await nextTask();
			expect(resumesOf(seen)).toHaveLength(1);
			expect(session.link.spec).toMatchObject({ headers: STALE });
			expect(session.refreshes).toBe(1);
			if (ending === "abort") {
				await session.link.request("ping");
				expect(postsOf(seen, "ping").at(-1)?.headers.get("Authorization")).toBe("Bearer stale");
			}
		},
	);

	it("asks a session whose request still waits for a shared fetch and keeps its credentials to it", async () => {
		const posted = Promise.withResolvers<void>();
		const accept = Promise.withResolvers<void>();
		const { url, seen } = serveExpiring(async ({ body }, cut) => {
			if (body.method !== "tools/list") return json(body.id, {});
			posted.resolve();
			await accept.promise;
			return cut(body.id);
		});
		const spec = httpSpec(url, STALE);
		const store = McpStore.memory();
		const host = legacyHost(spec, store);
		// Two sessions of one manager: the same handshake-era unit serves both.
		const first = refreshingLink(host, spec);
		const second = refreshingLink(host, spec);
		await first.link.connect();
		await second.link.connect();
		await first.link.request("ping");

		const leaving = new AbortController();
		const started = rejectionOf(first.link.request("tools/list", undefined, { signal: leaving.signal }));
		await posted.promise;
		const joined = second.link.request<{ tools: unknown }>("tools/list");
		// The second request joins the fetch the first one started, which then leaves.
		await nextTask();
		leaving.abort(new Error("first caller left"));
		await started;
		await nextTask();
		accept.resolve();

		expect((await joined).tools).toEqual(RESUMED.tools);
		expect(first.refreshes).toBe(0);
		expect(second.refreshes).toBe(1);
		expect(postsOf(seen, "tools/list")).toHaveLength(1);
		expect(resumesOf(seen).map(entry => entry.headers.get("Authorization"))).toEqual([
			"Bearer stale",
			"Bearer fresh",
		]);

		// The unit keeps the identity and headers it was created with; only the session that asked moves.
		expect(first.link.spec).toMatchObject({ headers: STALE });
		expect(mcpIdentity(first.link.spec)).toBe(mcpIdentity(spec));
		expect(mcpIdentity(second.link.spec)).toBe(mcpIdentity({ ...spec, headers: FRESH }));
		expect(store.get(mcpIdentity(spec), "tools/list", "{}")).toBeUndefined();
		await first.link.request("ping");
		await second.link.request("ping");
		expect(
			postsOf(seen, "ping")
				.slice(-2)
				.map(entry => entry.headers.get("Authorization")),
		).toEqual(["Bearer stale", "Bearer fresh"]);
	});

	it("uses a live shared waiter when the session asked for credentials leaves during its refresh", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		const late = Promise.withResolvers<Record<string, string> | null>();
		const posted = Promise.withResolvers<void>();
		const accept = Promise.withResolvers<void>();
		const { url, seen } = serveExpiring(async ({ body }, cut) => {
			if (body.method !== "tools/list") return json(body.id, {});
			posted.resolve();
			await accept.promise;
			return cut(body.id);
		});
		const spec = httpSpec(url, STALE);
		const host = legacyHost(spec);
		const first = refreshingLink(host, spec, () => {
			refreshStarted.resolve();
			return late.promise;
		});
		const second = refreshingLink(host, spec);
		await first.link.connect();
		await second.link.connect();
		const leaving = new AbortController();
		const started = rejectionOf(first.link.request("tools/list", undefined, { signal: leaving.signal }));
		await posted.promise;
		const joined = second.link.request<{ tools: unknown }>("tools/list");
		await nextTask();
		accept.resolve();
		await refreshStarted.promise;

		leaving.abort(new Error("the session refreshing credentials left"));
		await started;
		expect((await joined).tools).toEqual(RESUMED.tools);
		late.resolve(FRESH);
		await nextTask();

		expect(first.refreshes).toBe(1);
		expect(second.refreshes).toBe(1);
		expect(first.link.spec).toMatchObject({ headers: STALE });
		expect(second.link.spec).toMatchObject({ headers: FRESH });
		expect(postsOf(seen, "tools/list")).toHaveLength(1);
		expect(resumesOf(seen)).toHaveLength(2);
	});

	it("refreshes a 403 resume GET without replaying the accepted POST", async () => {
		const { url, seen } = serveExpiring(cutting("tools/call"), FRESH.Authorization, 403);
		const spec = httpSpec(url, STALE);
		const session = refreshingLink(legacyHost(spec), spec);
		await session.link.connect();

		expect((await session.link.request<{ tools: unknown }>("tools/call")).tools).toEqual(RESUMED.tools);
		expect(postsOf(seen, "tools/call")).toHaveLength(1);
		expect(resumesOf(seen)).toHaveLength(2);
		expect(session.refreshes).toBe(1);
	});

	it("keeps an accepted request that asks while an ordinary refresh is under way, refreshing once", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		const refresh = Promise.withResolvers<Record<string, string> | null>();
		const acceptList = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		const { url, seen } = serveExpiring(async ({ body, headers }, cut) => {
			if (body.method === "tools/list") {
				await acceptList.promise;
				return cut(body.id);
			}
			// Refused outright, so never accepted: the session sends a request other than a tool call again.
			if (body.method === "prompts/get" && headers.get("Authorization") !== FRESH.Authorization) {
				return new Response("expired", { status: 401 });
			}
			return json(body.id, { content: [] });
		});
		const spec = httpSpec(url, STALE);
		const access = observingAccess(legacyHost(spec), MCP_CREDENTIALS_METHOD, asked.resolve);
		const startRefresh = () => {
			refreshStarted.resolve();
			return refresh.promise;
		};
		const session = refreshingLink(access, spec, startRefresh);
		await session.link.connect();
		await session.link.request("ping");

		const accepted = session.link.request<{ tools: unknown }>("tools/list");
		const refused = session.link.request("prompts/get", { name: "refused", arguments: {} });
		// The refused request starts the refresh; only then is the accepted one's resume refused, and it asks.
		await refreshStarted.promise;
		acceptList.resolve();
		await asked.promise;
		refresh.resolve(FRESH);

		expect((await accepted).tools).toEqual(RESUMED.tools);
		expect(await refused).toMatchObject({ content: [] });
		expect(session.refreshes).toBe(1);
		expect(postsOf(seen, "tools/list")).toHaveLength(1);
		const auth = (entry: Seen) => entry.headers.get("Authorization");
		expect(resumesOf(seen).map(auth)).toEqual(["Bearer stale", "Bearer fresh"]);
		expect(postsOf(seen, "prompts/get").map(auth)).toEqual(["Bearer stale", "Bearer fresh"]);
		expect(session.link.spec).toMatchObject({ headers: FRESH });
	});

	it("keeps the session's other accepted requests running while it moves to the refreshed credentials", async () => {
		const slowAccepted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { url, seen } = serveExpiring(({ body }, cut) => {
			if (body.method === "tools/list") return cut(body.id);
			if (body.method !== "tools/call") return json(body.id, {});
			slowAccepted.resolve();
			const answer = { jsonrpc: "2.0", id: body.id, result: { content: [] } };
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(": accepted\n\n"));
						void release.promise.then(() => {
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(answer)}\n\n`));
							controller.close();
						});
					},
				}),
				SSE,
			);
		});
		const spec = httpSpec(url, STALE);
		const session = refreshingLink(legacyHost(spec), spec);
		await session.link.connect();
		const slow = session.link.request("tools/call", { name: "slow", arguments: {} });
		await slowAccepted.promise;

		expect((await session.link.request<{ tools: unknown }>("tools/list")).tools).toEqual(RESUMED.tools);
		expect(session.link.spec).toMatchObject({ headers: FRESH });
		release.resolve();

		expect(await slow).toMatchObject({ content: [] });
		expect(postsOf(seen, "tools/call")).toHaveLength(1);
		await session.link.request("ping");
		expect(postsOf(seen, "ping").at(-1)?.headers.get("Authorization")).toBe("Bearer fresh");
		expect(session.refreshes).toBe(1);
	});
});
