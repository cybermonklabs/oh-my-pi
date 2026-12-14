import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as http2 from "node:http2";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type ApiKeyResolver, stream, streamSimple, withAuth } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { openCodexCompactionEventStream } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { AssistantMessage, Context, FetchImpl, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import * as compression from "@oh-my-pi/pi-ai/utils/request-compression";
import * as transport from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	AgentClientMessageSchema,
	type AgentServerMessage,
	AgentServerMessageSchema,
	BidiAppendRequestSchema,
	BidiRequestIdSchema,
	ConversationStateStructureSchema,
	HeartbeatUpdateSchema,
	InteractionUpdateSchema,
	KvServerMessageSchema,
	SetBlobArgsSchema,
	TextDeltaUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import {
	AssignModelRequestSchema,
	AssignModelResponseSchema,
	type GetChatMessageRequest,
	GetChatMessageRequestSchema,
	GetChatMessageResponseSchema,
	GetUserJwtRequestSchema,
	GetUserJwtResponseSchema,
	ModelAssignmentSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import * as utils from "@oh-my-pi/pi-utils";
import { endpoint, sse, textEvents } from "../../ai/test/fixtures/openai-responses-server";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	sentCredential,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

let dir: string;
let clocks: FakeClocks;
let source: KeySource;
let storage: AuthStorage;

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-cursor-devin-codex-"));
	clocks = useFakeClocks();
	source = keySource(dir);
	storage = await AuthStorage.create(":memory:");
	vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	clearConfigValueCache();
	storage.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

/** Move both clocks 3 s, past the 2 s limit, and make the key command print `next` from its next run. */
function expire(next = source.token(2)): void {
	clocks.monotonicMs += 3_000;
	clocks.wallMs += 3_000;
	source.emit(next);
}

/**
 * The models.yml provider whose `!command` key every case resolves: a Codex provider at `codexBaseUrl`
 * with a header command, so Codex requests carry model headers too.
 */
async function keyRegistry(
	limited: boolean,
	codexBaseUrl = "https://codex.example/backend-api",
): Promise<ModelRegistry> {
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(
		modelsPath,
		JSON.stringify({
			providers: {
				"key-provider": {
					api: "openai-codex-responses",
					baseUrl: codexBaseUrl,
					apiKey: `!${source.command}`,
					...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
					headers: { "X-Header-Source": "!printf %s header-value" },
					models: [{ id: "codex-model", name: "Codex model" }],
				},
			},
		}),
	);
	return new ModelRegistry(storage, modelsPath);
}

/** `resolver` with a count of its calls: the admission and every later reread. */
function countedResolver(resolver: ApiKeyResolver): { resolver: ApiKeyResolver; calls: () => number } {
	let calls = 0;
	return {
		resolver: ctx => {
			calls++;
			return resolver(ctx);
		},
		calls: () => calls,
	};
}

interface ScriptedReread {
	reread: (signal?: AbortSignal | null) => Promise<{ apiKey: string }>;
	calls: () => number;
}

/** A reread for a direct `stream` call: each call returns the next of `keys`, or throws when that entry is an Error. */
function scriptedReread(keys: ReadonlyArray<string | Error>): ScriptedReread {
	let calls = 0;
	return {
		reread: async () => {
			const next = keys[Math.min(calls++, keys.length - 1)];
			if (next instanceof Error) throw next;
			return { apiKey: next };
		},
		calls: () => calls,
	};
}

function hasCredentialBit(message: AssistantMessage): boolean {
	return AIError.is(message.errorId ?? 0, AIError.Flag.CredentialPreparation);
}

/** Put a test double-sender on every fetch `preparedFetch` builds over a raw fetch; the result stays a final step. */
function atPreparedFetch(wrap: (prepared: FetchImpl) => FetchImpl): void {
	const original = utils.preparedFetch;
	vi.spyOn(utils, "preparedFetch").mockImplementation(fetch => {
		const prepared = original(fetch);
		return prepared === fetch ? prepared : utils.markFinalStep(wrap(prepared));
	});
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

function connectFrame(data: Uint8Array, flags = 0): Buffer {
	const bytes = Buffer.alloc(5 + data.length);
	bytes[0] = flags;
	bytes.writeUInt32BE(data.length, 1);
	bytes.set(data, 5);
	return bytes;
}

function serverFrame(message: Pick<AgentServerMessage, "message">): Buffer {
	return connectFrame(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, message)));
}

function textFrame(text: string): Buffer {
	return serverFrame({
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
			}),
		},
	});
}

function heartbeatFrame(): Buffer {
	return serverFrame({
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "heartbeat", value: create(HeartbeatUpdateSchema, {}) },
			}),
		},
	});
}

function turnEndedFrame(): Buffer {
	return serverFrame({
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
			}),
		},
	});
}

/** A server-side blob write, which the client answers with an append. */
function setBlobFrame(): Buffer {
	return serverFrame({
		message: {
			case: "kvServerMessage",
			value: create(KvServerMessageSchema, {
				id: 1,
				message: {
					case: "setBlobArgs",
					value: create(SetBlobArgsSchema, { blobId: Uint8Array.of(1, 2), blobData: Uint8Array.of(3) }),
				},
			}),
		},
	});
}

function checkpointFrame(): Buffer {
	return serverFrame({
		message: {
			case: "conversationCheckpointUpdate",
			value: create(ConversationStateStructureSchema, {
				rootPromptMessagesJson: [Uint8Array.of(1)],
				turns: [Uint8Array.of(2)],
			}),
		},
	});
}

function connectErrorFrame(code: string, message: string): Buffer {
	return connectFrame(Buffer.from(JSON.stringify({ error: { code, message } }), "utf8"), 0x02);
}

/** A Cursor model with a discovered wire sibling (`gpt-5.6-sol-medium`), so a model-not-found answer reopens. */
function cursorModel(baseUrl: string): Model<"cursor-agent"> {
	return buildModel({
		id: "gpt-5.6-sol",
		requestModelId: "gpt-5.6-sol-none",
		name: "Cursor fixture",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	});
}

function requestUrl(input: string | URL | Request): string {
	return input instanceof Request ? input.url : String(input);
}

function isRunSse(input: string | URL | Request): boolean {
	return requestUrl(input).endsWith("/agent.v1.AgentService/RunSSE");
}

/** What one Cursor HTTP/1 POST is: `run` for RunSSE, else the case of the client message it appends. */
function cursorPostKind(input: string | URL | Request, init: RequestInit | undefined): string {
	if (isRunSse(input)) return "run";
	const append = fromBinary(BidiAppendRequestSchema, init?.body as Uint8Array);
	return fromBinary(AgentClientMessageSchema, append.dataBinary).message.case ?? "";
}

interface CursorPost {
	kind: string;
	credential: string;
	headerNames: string[];
	callerHeader: string | null;
}

/**
 * The physical observer of Cursor HTTP/1, which takes no fetch option: a spy on `globalThis.fetch` that
 * records each POST to `origin`, then hands it to the real fetch. `afterSend` runs once the real fetch started.
 */
function observeCursorPosts(origin: string, afterSend?: (post: CursorPost, index: number) => void): CursorPost[] {
	const posts: CursorPost[] = [];
	const realFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		if (!requestUrl(input).startsWith(origin)) return realFetch(input, init);
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const post: CursorPost = {
			kind: cursorPostKind(input, init),
			credential: sentCredential(input, init),
			headerNames: Object.keys(headers),
			callerHeader: sentHeaders(input, init).get("x-caller"),
		};
		posts.push(post);
		const response = realFetch(input, init);
		afterSend?.(post, posts.length - 1);
		return response;
	}) as typeof fetch);
	return posts;
}

interface CursorHttp1Server {
	url: string;
	/** Kinds of the POSTs the server read whole, in arrival order. */
	received: string[];
	/** The response stream of each RunSSE, in arrival order. */
	runs: ReadableStreamDefaultController<Uint8Array>[];
	until(predicate: () => boolean): Promise<void>;
	stop(): void;
}

/**
 * Serves RunSSE and BidiAppend. `holdRun` delays each RunSSE response. With `finish`, the server ends a
 * request's turn on its latest RunSSE stream once `runsPerRequest` RunSSE requests and the run request append
 * of that request id arrived. Matching by request id matters: a RunSSE the client aborted before it reached
 * the server must not hold up the turn of the request that replaced it.
 */
function cursorHttp1Server(
	options: { holdRun?: Promise<void>; finish?: boolean; runsPerRequest?: number } = {},
): CursorHttp1Server {
	const received: string[] = [];
	const runs: ReadableStreamDefaultController<Uint8Array>[] = [];
	const runsByRequest = new Map<string, ReadableStreamDefaultController<Uint8Array>[]>();
	const runRequested = new Set<string>();
	const finished = new Set<string>();
	const waiters: Array<{ predicate: () => boolean; resolve: () => void }> = [];
	const arrived = (): void => {
		for (const requestId of options.finish ? runRequested : []) {
			const streams = runsByRequest.get(requestId) ?? [];
			if (finished.has(requestId) || streams.length < (options.runsPerRequest ?? 1)) continue;
			finished.add(requestId);
			const run = streams.at(-1)!;
			run.enqueue(textFrame("ok"));
			run.enqueue(turnEndedFrame());
			run.close();
		}
		for (const waiter of waiters.filter(each => each.predicate())) {
			waiters.splice(waiters.indexOf(waiter), 1);
			waiter.resolve();
		}
	};
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			let body: Uint8Array;
			try {
				body = new Uint8Array(await request.arrayBuffer());
			} catch {
				return new Response(null, { status: 499 });
			}
			if (isRunSse(request.url)) {
				await options.holdRun;
				received.push("run");
				const requestId = fromBinary(BidiRequestIdSchema, body.subarray(5)).requestId;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							// A keepalive the client ignores, so the response headers go out before the turn's frames.
							controller.enqueue(heartbeatFrame());
							runs.push(controller);
							runsByRequest.set(requestId, [...(runsByRequest.get(requestId) ?? []), controller]);
							arrived();
						},
					}),
					{ headers: { "content-type": "application/connect+proto" } },
				);
			}
			const append = fromBinary(BidiAppendRequestSchema, body);
			const kind = fromBinary(AgentClientMessageSchema, append.dataBinary).message.case ?? "";
			received.push(kind);
			if (kind === "runRequest") runRequested.add(append.requestId?.requestId ?? "");
			arrived();
			return new Response(null, { headers: { "content-type": "application/proto" } });
		},
	});
	return {
		url: server.url.origin,
		received,
		runs,
		async until(predicate) {
			if (predicate()) return;
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const waiter = { predicate, resolve };
			waiters.push(waiter);
			// A failure bound, not a scheduling guess: only arrivals at the server resolve the wait.
			const timer = setTimeout(
				() => reject(new Error(`Cursor server never saw the expected requests: ${received.join(",")}`)),
				10_000,
			);
			await promise.finally(() => clearTimeout(timer));
		},
		stop: () => server.stop(true),
	};
}

/** Capture Cursor's 5 s heartbeat timer so the case triggers each heartbeat itself. */
function captureHeartbeat(): () => void {
	const realSetInterval = globalThis.setInterval;
	let heartbeat: (() => void) | undefined;
	vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: () => void, timeout?: number) => {
		if (timeout !== 5_000) return realSetInterval(handler, timeout);
		heartbeat = handler;
		return realSetInterval(() => {}, 2 ** 30);
	}) as typeof setInterval);
	return () => {
		if (!heartbeat) throw new Error("Cursor never armed its heartbeat");
		heartbeat();
	};
}

/** One Cursor turn over HTTP/1 through `stream`, with the registry's key and its reread. */
function cursorHttp1Turn(
	registry: ModelRegistry,
	baseUrl: string,
	extra: { onPayload?: () => undefined; resolver?: ApiKeyResolver } = {},
): Promise<AssistantMessage> {
	return withAuth(extra.resolver ?? registry.resolver("key-provider"), (apiKey, rereadApiKey) =>
		stream(cursorModel(baseUrl), context, {
			apiKey,
			rereadApiKey,
			transport: "http1",
			headers: { "X-Caller": source.token(1) },
			onPayload: extra.onPayload,
		}).result(),
	);
}

describe("Cursor HTTP/1 sends through the call's source", () => {
	test("C1: after the first POST lasts 3 s, the next append and a heartbeat append carry the new key", async () => {
		const heartbeat = captureHeartbeat();
		const runResponse = Promise.withResolvers<void>();
		const server = cursorHttp1Server({ holdRun: runResponse.promise });
		const posts = observeCursorPosts(server.url);
		try {
			const registry = await keyRegistry(true);
			const turn = cursorHttp1Turn(registry, server.url);
			await server.until(() => server.received.includes("runRequest"));
			expire();
			runResponse.resolve();
			await server.until(() => server.runs.length === 1);
			server.runs[0].enqueue(setBlobFrame());
			await server.until(() => server.received.includes("kvClientMessage"));
			heartbeat();
			await server.until(() => server.received.includes("clientHeartbeat"));
			server.runs[0].enqueue(textFrame("ok"));
			server.runs[0].enqueue(turnEndedFrame());
			server.runs[0].close();
			const result = await turn;

			expect(posts.map(post => [post.kind, post.credential])).toEqual([
				["run", source.token(1)],
				["runRequest", source.token(1)],
				["kvClientMessage", source.token(2)],
				["clientHeartbeat", source.token(2)],
			]);
			expect(source.runs()).toBe(2);
			expect(result.stopReason).toBe("stop");
		} finally {
			server.stop();
		}
	});

	test("C6: without apiKeyMaxAgeSeconds the same turn sends the first key in every POST and reads the key once", async () => {
		const heartbeat = captureHeartbeat();
		const runResponse = Promise.withResolvers<void>();
		const server = cursorHttp1Server({ holdRun: runResponse.promise });
		const posts = observeCursorPosts(server.url);
		try {
			const registry = await keyRegistry(false);
			const counted = countedResolver(registry.resolver("key-provider"));
			const turn = cursorHttp1Turn(registry, server.url, { resolver: counted.resolver });
			await server.until(() => server.received.includes("runRequest"));
			expire();
			runResponse.resolve();
			await server.until(() => server.runs.length === 1);
			server.runs[0].enqueue(setBlobFrame());
			await server.until(() => server.received.includes("kvClientMessage"));
			heartbeat();
			await server.until(() => server.received.includes("clientHeartbeat"));
			server.runs[0].enqueue(textFrame("ok"));
			server.runs[0].enqueue(turnEndedFrame());
			server.runs[0].close();
			const result = await turn;

			expect(posts.map(post => [post.kind, post.credential])).toEqual([
				["run", source.token(1)],
				["runRequest", source.token(1)],
				["kvClientMessage", source.token(1)],
				["clientHeartbeat", source.token(1)],
			]);
			expect(source.runs()).toBe(1);
			expect(counted.calls()).toBe(1);
			expect(result.stopReason).toBe("stop");
		} finally {
			server.stop();
		}
	});

	test("B1: RunSSE and the first append are both prepared as built; RunSSE sends first with the built key and the append goes round again with the new one", async () => {
		const server = cursorHttp1Server({ finish: true });
		const posts = observeCursorPosts(server.url);
		try {
			const registry = await keyRegistry(true);
			const result = await cursorHttp1Turn(registry, server.url, { onPayload: () => void expire() });

			expect(posts.map(post => [post.kind, post.credential])).toEqual([
				["run", source.token(1)],
				["runRequest", source.token(2)],
			]);
			expect(source.runs()).toBe(2);
			expect(result.stopReason).toBe("stop");
		} finally {
			server.stop();
		}
	});

	test("B1: with the append reaching its send step first, the append sends the built key and RunSSE goes round again with the new one", async () => {
		atPreparedFetch(prepared => async (input, init) => {
			if (isRunSse(input)) await Promise.resolve();
			return prepared(input, init);
		});
		const server = cursorHttp1Server({ finish: true });
		const posts = observeCursorPosts(server.url);
		try {
			const registry = await keyRegistry(true);
			const result = await cursorHttp1Turn(registry, server.url, { onPayload: () => void expire() });

			expect(posts.map(post => [post.kind, post.credential])).toEqual([
				["runRequest", source.token(1)],
				["run", source.token(2)],
			]);
			expect(source.runs()).toBe(2);
			expect(result.stopReason).toBe("stop");
		} finally {
			server.stop();
		}
	});

	test("B1: an append aborted before its send step consumes no claim, so RunSSE still sends the built key", async () => {
		const reason = new Error("append cancelled before its send step");
		const abortedAttempts: unknown[] = [];
		let firstAppend = true;
		atPreparedFetch(prepared => async (input, init) => {
			if (isRunSse(input)) {
				await Promise.resolve();
				return prepared(input, init);
			}
			if (firstAppend) {
				firstAppend = false;
				const controller = new AbortController();
				controller.abort(reason);
				await prepared(input, { ...init, signal: controller.signal }).then(
					() => abortedAttempts.push("sent"),
					error => abortedAttempts.push(error),
				);
			}
			return prepared(input, init);
		});
		const server = cursorHttp1Server({ finish: true });
		const posts = observeCursorPosts(server.url);
		try {
			const registry = await keyRegistry(true);
			const result = await cursorHttp1Turn(registry, server.url, { onPayload: () => void expire() });

			expect(abortedAttempts).toEqual([reason]);
			expect(posts.map(post => [post.kind, post.credential])).toEqual([
				["run", source.token(1)],
				["runRequest", source.token(2)],
			]);
			expect(result.stopReason).toBe("stop");
		} finally {
			server.stop();
		}
	});

	test("B1: an append aborted in flight after its physical send keeps the claim taken, so the next RunSSE resolves the new key", async () => {
		const inFlight = new AbortController();
		const abortedSettled = Promise.withResolvers<void>();
		let firstAppend = true;
		atPreparedFetch(prepared => async (input, init) => {
			if (isRunSse(input)) {
				await abortedSettled.promise;
				return prepared(input, init);
			}
			if (firstAppend) {
				firstAppend = false;
				const signal = init?.signal ? AbortSignal.any([init.signal, inFlight.signal]) : inFlight.signal;
				await prepared(input, { ...init, signal }).catch(() => undefined);
				abortedSettled.resolve();
			}
			return prepared(input, init);
		});
		const server = cursorHttp1Server({ finish: true });
		const posts = observeCursorPosts(server.url, (_post, index) => {
			if (index === 0) inFlight.abort(new Error("append cancelled in flight"));
		});
		try {
			const registry = await keyRegistry(true);
			const result = await cursorHttp1Turn(registry, server.url, { onPayload: () => void expire() });

			const sent = posts.map(post => [post.kind, post.credential]);
			expect(sent[0]).toEqual(["runRequest", source.token(1)]);
			expect(sent.slice(1)).toHaveLength(2);
			expect(sent.slice(1)).toEqual(
				expect.arrayContaining([
					["run", source.token(2)],
					["runRequest", source.token(2)],
				]),
			);
			expect(result.stopReason).toBe("stop");
		} finally {
			server.stop();
		}
	});

	test("C4/C5: a RunSSE sent twice 3 s apart at the preparedFetch seam carries the built key, then the new one, and keeps the caller's header and the header order", async () => {
		atPreparedFetch(prepared => async (input, init) => {
			if (!isRunSse(input)) return prepared(input, init);
			const first = await prepared(input, init);
			await first.body?.cancel();
			expire();
			return prepared(input, init);
		});
		const server = cursorHttp1Server({ finish: true, runsPerRequest: 2 });
		const posts = observeCursorPosts(server.url);
		try {
			const registry = await keyRegistry(true);
			const result = await cursorHttp1Turn(registry, server.url);

			const runs = posts.filter(post => post.kind === "run");
			expect(runs.map(post => post.credential)).toEqual([source.token(1), source.token(2)]);
			expect(runs.map(post => post.callerHeader)).toEqual([source.token(1), source.token(1)]);
			expect(runs[1].headerNames).toEqual(runs[0].headerNames);
			expect(source.runs()).toBe(2);
			expect(result.stopReason).toBe("stop");
		} finally {
			server.stop();
		}
	});
});

interface CursorHttp2Stream {
	authorization: string;
	requestedModel: string;
}

/**
 * Serves Cursor's HTTP/2 Run. `answer` gets each stream's index (0-based) once its run request
 * arrived and ends that stream.
 */
async function cursorHttp2Server(
	answer: (stream: http2.ServerHttp2Stream, index: number) => void,
): Promise<{ url: string; streams: CursorHttp2Stream[]; stop(): void }> {
	const streams: CursorHttp2Stream[] = [];
	const sessions = new Set<http2.Http2Session>();
	const server = http2.createServer();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
		let pending = Buffer.alloc(0);
		const onData = (chunk: Buffer): void => {
			pending = Buffer.concat([pending, chunk]);
			if (pending.length < 5 || pending.length < 5 + pending.readUInt32BE(1)) return;
			stream.off("data", onData);
			const message = fromBinary(AgentClientMessageSchema, pending.subarray(5, 5 + pending.readUInt32BE(1)));
			const runRequest = message.message.case === "runRequest" ? message.message.value : undefined;
			streams.push({
				authorization: String(headers.authorization ?? "").replace(/^Bearer /, ""),
				requestedModel: runRequest?.requestedModel?.modelId ?? "",
			});
			stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
			answer(stream, streams.length - 1);
		};
		stream.on("data", onData);
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected an HTTP/2 listener");
	return {
		url: `http://127.0.0.1:${address.port}`,
		streams,
		stop() {
			for (const session of sessions) session.destroy();
			server.close();
		},
	};
}

describe("Cursor HTTP/2 reopens through the call's source", () => {
	for (const limited of [true, false]) {
		test(
			limited
				? "a model-not-found reopen 3 s after the first Run request carries the new key"
				: "C6: without apiKeyMaxAgeSeconds the model-not-found reopen carries the first key and reads it once",
			async () => {
				const server = await cursorHttp2Server((stream, index) => {
					if (index === 0) {
						expire();
						stream.end(connectErrorFrame("not_found", "Error"));
						return;
					}
					stream.end(Buffer.concat([textFrame("ok"), turnEndedFrame()]));
				});
				try {
					const registry = await keyRegistry(limited);
					const counted = countedResolver(registry.resolver("key-provider"));
					const result = await withAuth(counted.resolver, (apiKey, rereadApiKey) =>
						stream(cursorModel(server.url), context, {
							apiKey,
							rereadApiKey,
							sessionId: crypto.randomUUID(),
							wireModelId: "gpt-5.6-sol-medium",
						}).result(),
					);

					expect(server.streams.map(stream => stream.authorization)).toEqual(
						[1, limited ? 2 : 1].map(n => source.token(n)),
					);
					expect(server.streams[1]?.requestedModel).toBe("gpt-5.6-sol-medium");
					expect(source.runs()).toBe(limited ? 2 : 1);
					if (!limited) expect(counted.calls()).toBe(1);
					expect(result.stopReason).toBe("stop");
				} finally {
					server.stop();
				}
			},
		);
	}
});

describe("Cursor catches a credential preparation failure without another send", () => {
	test("C9 stream catch: a reopen whose key read fails with a model-not-found text ends the call with the marked error, while a model-not-found answer still reopens with the discovered id", async () => {
		const failure = new Error("Connect error not_found: key service lost the model");
		for (const marked of [true, false]) {
			const server = await cursorHttp2Server((stream, index) => {
				if (index === 0) {
					stream.end(Buffer.concat([textFrame("before"), checkpointFrame()]));
					return;
				}
				if (index === 1 && !marked) {
					stream.end(connectErrorFrame("not_found", "Error"));
					return;
				}
				stream.end(Buffer.concat([textFrame(" after"), turnEndedFrame()]));
			});
			const reread = scriptedReread(marked ? [failure, source.token(2)] : [source.token(2)]);
			try {
				const result = await stream(cursorModel(server.url), context, {
					apiKey: source.token(1),
					rereadApiKey: reread.reread,
					sessionId: crypto.randomUUID(),
					wireModelId: "gpt-5.6-sol-medium",
					providerRetryWait: async () => {},
				}).result();

				if (marked) {
					expect(server.streams).toHaveLength(1);
					expect(result.stopReason).toBe("error");
					expect(result.errorMessage).toContain("key service lost the model");
					expect(hasCredentialBit(result)).toBe(true);
				} else {
					expect(server.streams.map(stream => stream.requestedModel)).toEqual([
						"gpt-5.6-sol",
						"gpt-5.6-sol",
						"gpt-5.6-sol-medium",
					]);
					expect(result.stopReason).toBe("stop");
				}
			} finally {
				server.stop();
			}
		}
	});

	test("C9 append and RunSSE: an append whose key read fails ends the run with the marked error and no reopen, while a failed append POST still reopens", async () => {
		const failure = new Error("503 Service Unavailable: key service timeout");
		for (const marked of [true, false]) {
			let rejectedAppend = false;
			const server = cursorHttp1Server({ finish: true });
			const realFetch = globalThis.fetch;
			const posts: string[] = [];
			const appendRejected = Promise.withResolvers<void>();
			const spy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
				input: string | URL | Request,
				init?: RequestInit,
			) => {
				if (!requestUrl(input).startsWith(server.url)) return realFetch(input, init);
				posts.push(cursorPostKind(input, init));
				if (!marked && !rejectedAppend && !isRunSse(input)) {
					rejectedAppend = true;
					appendRejected.resolve();
					return new Response("unavailable", { status: 503 });
				}
				// The first RunSSE leaves only after the failed append aborted it, so it never reaches the server:
				// a loaded host gives that order too, and the reopen must not depend on that RunSSE.
				if (!marked && isRunSse(input) && posts.filter(kind => kind === "run").length === 1) {
					await appendRejected.promise;
				}
				return realFetch(input, init);
			}) as typeof fetch);
			const reread = scriptedReread(marked ? [failure] : [source.token(1)]);
			try {
				const result = await stream(cursorModel(server.url), context, {
					apiKey: source.token(1),
					rereadApiKey: reread.reread,
					transport: "http1",
					providerRetryWait: async () => {},
				}).result();

				if (marked) {
					expect(posts).toEqual(["run"]);
					expect(result.stopReason).toBe("error");
					expect(result.errorMessage).toContain("key service timeout");
					expect(hasCredentialBit(result)).toBe(true);
				} else {
					expect(posts.filter(kind => kind === "run")).toHaveLength(2);
					expect(result.stopReason).toBe("stop");
				}
			} finally {
				spy.mockRestore();
				server.stop();
			}
		}
	});
});

// ---------------------------------------------------------------------------
// Devin
// ---------------------------------------------------------------------------

function devinModel(): Model<"devin-agent"> {
	return buildModel({
		id: "devin-router-fixture",
		name: "Devin router fixture",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://devin.example",
		requestModelId: "adaptive",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		compat: { modelRouter: true },
	});
}

function devinChatRequest(body: RequestInit["body"]): GetChatMessageRequest {
	const bytes = new Uint8Array(body as Uint8Array);
	const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1, false);
	return fromBinary(GetChatMessageRequestSchema, bytes.subarray(5, 5 + length));
}

interface DevinSend {
	operation: "auth" | "assignment" | "chat";
	apiKey: string;
	userJwt?: string;
	assignmentJwt?: string;
	callerHeader?: string | null;
	headerNames?: string[];
}

/** Devin's edge as the raw fetch below the transport: the JWTs it hands out name the key they came from. */
function devinEdge(sends: DevinSend[]): FetchImpl {
	return async (input, init) => {
		const url = requestUrl(input);
		if (url.includes("GetUserJwt")) {
			const apiKey = fromBinary(GetUserJwtRequestSchema, init?.body as Uint8Array).metadata?.apiKey ?? "";
			sends.push({ operation: "auth", apiKey });
			return new Response(
				toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: `user-for-${apiKey}` })),
			);
		}
		if (url.includes("AssignModel")) {
			const apiKey = fromBinary(AssignModelRequestSchema, init?.body as Uint8Array).metadata?.apiKey ?? "";
			sends.push({ operation: "assignment", apiKey });
			return new Response(
				toBinary(
					AssignModelResponseSchema,
					create(AssignModelResponseSchema, {
						assignment: create(ModelAssignmentSchema, {
							modelUid: `model-for-${apiKey}`,
							assignmentJwt: `assignment-for-${apiKey}`,
						}),
					}),
				),
			);
		}
		const chat = devinChatRequest(init?.body);
		sends.push({
			operation: "chat",
			apiKey: chat.metadata?.apiKey ?? "",
			userJwt: chat.metadata?.userJwt,
			assignmentJwt: chat.modelAssignmentJwt,
			callerHeader: sentHeaders(input, init).get("x-caller"),
			headerNames: Object.keys((init?.headers ?? {}) as Record<string, string>),
		});
		return new Response(
			connectFrame(
				toBinary(
					GetChatMessageResponseSchema,
					create(GetChatMessageResponseSchema, { deltaText: "ok", stopReason: StopReason.STOP_PATTERN }),
				),
			),
		);
	};
}

/** Send each Devin chat request twice, 3 s apart, at the transport (`transportFetch`) seam. */
function doubleDevinChatAtTransport(): void {
	const original = transport.transportFetch;
	vi.spyOn(transport, "transportFetch").mockImplementation((model, fetchImpl, beforeDispatch) => {
		const built = original(model, fetchImpl, beforeDispatch);
		if (built === fetchImpl) return built;
		const doubled: FetchImpl = async (input, init) => {
			if (!requestUrl(input).includes("GetChatMessage")) return built(input, init);
			const first = await built(input, init);
			await first.arrayBuffer();
			expire();
			return built(input, init);
		};
		for (const stamp of Object.getOwnPropertySymbols(built)) {
			Object.defineProperty(doubled, stamp, Object.getOwnPropertyDescriptor(built, stamp)!);
		}
		return doubled;
	});
}

describe("Devin sends its chat through the call's source", () => {
	for (const limited of [true, false]) {
		test(
			limited
				? "C4/C5: a chat sent twice 3 s apart at the transport seam carries the built key, then the new key with a user and assignment JWT minted from it, and keeps the caller's header"
				: "C6: without apiKeyMaxAgeSeconds a chat sent twice carries the first key both times and reads it once",
			async () => {
				doubleDevinChatAtTransport();
				const registry = await keyRegistry(limited);
				const counted = countedResolver(registry.resolver("key-provider"));
				const sends: DevinSend[] = [];
				const result = await streamSimple(devinModel(), context, {
					apiKey: counted.resolver,
					headers: { "X-Caller": source.token(1) },
					fetch: devinEdge(sends),
				}).result();

				const first = source.token(1);
				const second = limited ? source.token(2) : first;
				expect(sends.map(send => [send.operation, send.apiKey])).toEqual(
					limited
						? [
								["auth", first],
								["assignment", first],
								["chat", first],
								["auth", second],
								["assignment", second],
								["chat", second],
							]
						: [
								["auth", first],
								["assignment", first],
								["chat", first],
								["chat", first],
							],
				);
				const chats = sends.filter(send => send.operation === "chat");
				expect(chats.map(chat => [chat.userJwt, chat.assignmentJwt])).toEqual([
					[`user-for-${first}`, `assignment-for-${first}`],
					[`user-for-${second}`, `assignment-for-${second}`],
				]);
				expect(chats.map(chat => chat.callerHeader)).toEqual([first, first]);
				expect(chats[1].headerNames).toEqual(chats[0].headerNames);
				expect(source.runs()).toBe(limited ? 2 : 1);
				if (!limited) expect(counted.calls()).toBe(1);
				expect(result.stopReason).toBe("stop");
			},
		);
	}
});

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

/** A Codex access token naming `account` and `residency`, built at run time. */
function codexToken(account: string, residency: string): string {
	const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return [
		segment({ alg: "none" }),
		segment({
			"https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_data_residency: residency },
		}),
		"signature",
	].join(".");
}

function codexResponses(): Response {
	return sse(textEvents("ok", "resp_codex"));
}

function rateLimited(): Response {
	return new Response(JSON.stringify({ error: { type: "rate_limit_error", message: "Too many requests" } }), {
		status: 429,
		headers: { "content-type": "application/json", "retry-after": "0" },
	});
}

function streamEndingEarly(): Response {
	return sse([{ type: "response.created", response: { id: "resp_early" } }]);
}

interface CodexSend {
	credential: string;
	account: string | null;
	residency: string | null;
	callerHeader: string | null;
}

function codexSend(input: string | URL | Request, init: RequestInit | undefined): CodexSend {
	const headers = sentHeaders(input, init);
	return {
		credential: sentCredential(input, init),
		account: headers.get("chatgpt-account-id"),
		residency: headers.get("x-openai-internal-codex-residency"),
		callerHeader: headers.get("x-caller"),
	};
}

async function codexModel(registry: ModelRegistry): Promise<{ model: Model; headerResolutions: () => number }> {
	const found = registry.find("key-provider", "codex-model");
	if (!found?.resolveHeaders) throw new Error(`Expected the Codex model: ${JSON.stringify(registry.getError())}`);
	const resolveHeaders = found.resolveHeaders;
	let headerResolutions = 0;
	return {
		model: {
			...found,
			resolveHeaders: signal => {
				headerResolutions++;
				return resolveHeaders(signal);
			},
		},
		headerResolutions: () => headerResolutions,
	};
}

describe("Codex SSE sends through the call's source", () => {
	for (const limited of [true, false]) {
		test(
			limited
				? "C4/C5: a request sent twice 3 s apart below compression carries the built token, then the new token with its own account and residency, and keeps the caller's header"
				: "C6: without apiKeyMaxAgeSeconds a request sent twice below compression carries the first token both times",
			async () => {
				const firstToken = codexToken("acct-1", "us");
				const secondToken = codexToken("acct-2", "eu");
				source.emit(firstToken);
				const original = compression.wrapFetchForRequestCompression;
				vi.spyOn(compression, "wrapFetchForRequestCompression").mockImplementation((base, model) =>
					original(async (input, init) => {
						const first = await base(input, init);
						await first.body?.cancel();
						expire(secondToken);
						return base(input, init);
					}, model),
				);
				const registry = await keyRegistry(limited);
				const counted = countedResolver(registry.resolver("key-provider"));
				const { model, headerResolutions } = await codexModel(registry);
				const sends: CodexSend[] = [];
				const result = await streamSimple(model, context, {
					apiKey: counted.resolver,
					preferWebsockets: false,
					headers: { "X-Caller": firstToken },
					fetch: async (input, init) => {
						sends.push(codexSend(input, init));
						return codexResponses();
					},
				}).result();

				expect(sends).toEqual([
					{ credential: firstToken, account: "acct-1", residency: "us", callerHeader: firstToken },
					limited
						? { credential: secondToken, account: "acct-2", residency: "eu", callerHeader: firstToken }
						: { credential: firstToken, account: "acct-1", residency: "us", callerHeader: firstToken },
				]);
				expect(source.runs()).toBe(limited ? 2 : 1);
				if (!limited) {
					expect(counted.calls()).toBe(1);
					expect(headerResolutions()).toBe(1);
				}
				expect(result.stopReason).toBe("stop");
			},
		);
	}
});

describe("Codex catches a credential preparation failure without another send", () => {
	async function codexTurn(
		reread: ScriptedReread,
		fetchImpl: FetchImpl,
		extra: { codexSseMaxAttempts?: number } = {},
	): Promise<AssistantMessage> {
		const registry = await keyRegistry(true);
		const { model } = await codexModel(registry);
		return stream(model as Model<"openai-codex-responses">, context, {
			apiKey: source.token(1),
			rereadApiKey: reread.reread,
			preferWebsockets: false,
			fetch: fetchImpl,
			...extra,
		}).result();
	}

	test("C9 fetchAttempt: an attempt whose key read fails after a 429 is not attempted again, while a rejected attempt still is", async () => {
		const failure = new Error("503 Service Unavailable: key service timeout");
		for (const marked of [true, false]) {
			const reread = scriptedReread(marked ? [failure] : [source.token(1)]);
			let sends = 0;
			const result = await codexTurn(reread, async () => {
				sends++;
				if (sends === 1) return rateLimited();
				if (sends === 2) throw new TypeError("fetch failed");
				return codexResponses();
			});

			if (marked) {
				expect(sends).toBe(1);
				expect(reread.calls()).toBe(1);
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain("key service timeout");
				expect(hasCredentialBit(result)).toBe(true);
			} else {
				expect(sends).toBe(3);
				expect(result.stopReason).toBe("stop");
			}
		}
	});

	test("C9 networkFailureError: a key read that fails with a refused connection keeps its own error, while a refused send still gets the network sentence", async () => {
		const refused = (where: string) =>
			Object.assign(new Error(`connect ECONNREFUSED ${where}`), { code: "ECONNREFUSED" });
		for (const marked of [true, false]) {
			const reread = scriptedReread(marked ? [refused("127.0.0.1:8200")] : [source.token(1)]);
			let sends = 0;
			const result = await codexTurn(
				reread,
				async () => {
					sends++;
					if (sends === 1) return rateLimited();
					throw new TypeError("fetch failed", { cause: refused("127.0.0.1:443") });
				},
				{ codexSseMaxAttempts: 2 },
			);

			expect(result.stopReason).toBe("error");
			if (marked) {
				expect(result.errorMessage).toContain("connect ECONNREFUSED 127.0.0.1:8200");
				expect(hasCredentialBit(result)).toBe(true);
			} else {
				expect(result.errorMessage).toContain("Couldn't connect to codex.example");
			}
		}
	});

	test("C9 provider retry and recoveries: a retry whose key read fails ends the call with the marked error, while an early stream end is retried again", async () => {
		const failure = new Error("upstream timeout reading the key");
		for (const marked of [true, false]) {
			const reread = scriptedReread(marked ? [failure] : [source.token(1)]);
			let sends = 0;
			const result = await codexTurn(reread, async () => {
				sends++;
				return sends <= 2 ? streamEndingEarly() : codexResponses();
			});

			if (marked) {
				expect(sends).toBe(1);
				expect(reread.calls()).toBe(1);
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain("upstream timeout reading the key");
				expect(hasCredentialBit(result)).toBe(true);
			} else {
				expect(sends).toBe(3);
				expect(result.stopReason).toBe("stop");
			}
		}
	});

	/** A call's credential shared by two Codex requests, as a compaction attempt loop or a thinking-loop retry shares it. */
	function sharedCredential(reread: ScriptedReread): transport.CallCredential {
		const callSource = utils.createSendCredentialSource({ admitted: source.token(1), reread: reread.reread });
		if (!callSource) throw new Error("Expected a source for a reread");
		return { source: callSource, derive: apiKey => ({ apiKey, patch: {} }) };
	}

	test("C9 WebSocket connect: a later request whose handshake key read fails ends with the marked error and no SSE fallback, while a refused handshake still falls back", async () => {
		const failure = new Error("503 Service Unavailable: key service timeout");
		for (const marked of [true, false]) {
			let upgrades = 0;
			const wire = endpoint(undefined, {
				rejectUpgrade: () => (++upgrades > 1 ? new Response("refused", { status: 503 }) : undefined),
			});
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const registry = await keyRegistry(true, wire.server.url.origin);
				const { model } = await codexModel(registry);
				const reread = scriptedReread(marked ? [failure, source.token(2)] : [source.token(2)]);
				const options = {
					apiKey: source.token(1),
					sendCredential: sharedCredential(reread),
					preferWebsockets: true,
					sessionId: "command-key-codex-connect",
					providerSessionState,
				};
				const first = await stream(model as Model<"openai-codex-responses">, context, options).result();
				expect(first.stopReason).toBe("stop");
				const second = await stream(model as Model<"openai-codex-responses">, context, options).result();

				if (marked) {
					expect(wire.upgrades).toHaveLength(1);
					expect(wire.httpRequests).toHaveLength(0);
					expect(second.stopReason).toBe("error");
					expect(second.errorMessage).toContain("key service timeout");
					expect(hasCredentialBit(second)).toBe(true);
				} else {
					expect(wire.upgrades.map(upgrade => upgrade.headers.get("authorization"))).toEqual([
						`Bearer ${source.token(1)}`,
						`Bearer ${source.token(2)}`,
					]);
					expect(wire.httpRequests).toHaveLength(1);
					expect(second.stopReason).toBe("stop");
				}
			} finally {
				for (const state of providerSessionState.values()) state.close();
				await wire.server.stop(true);
			}
		}
	});

	test("C9 compaction WebSocket connect: a later compaction whose handshake key read fails rejects with the marked error and no SSE fallback, while a refused handshake still falls back", async () => {
		const failure = new Error("503 Service Unavailable: key service timeout");
		for (const marked of [true, false]) {
			let upgrades = 0;
			const wire = endpoint(undefined, {
				rejectUpgrade: () => (++upgrades > 1 ? new Response("refused", { status: 503 }) : undefined),
			});
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const registry = await keyRegistry(true, wire.server.url.origin);
				const { model } = await codexModel(registry);
				const reread = scriptedReread(marked ? [failure, source.token(2)] : [source.token(2)]);
				const options = {
					apiKey: source.token(1),
					sendCredential: sharedCredential(reread),
					preferWebsockets: true,
					sessionId: "command-key-codex-compaction",
					providerSessionState,
				};
				const body = { model: "codex-model", input: [], stream: true };
				const codex = model as Model<"openai-codex-responses">;
				for await (const _event of await openCodexCompactionEventStream(codex, body, options)) {
				}
				const second = openCodexCompactionEventStream(codex, body, options).then(async events => {
					for await (const _event of events) {
					}
				});

				if (marked) {
					await expect(second).rejects.toBe(failure);
					expect(wire.upgrades).toHaveLength(1);
					expect(wire.httpRequests).toHaveLength(0);
				} else {
					await second;
					expect(wire.upgrades).toHaveLength(2);
					expect(wire.httpRequests).toHaveLength(1);
				}
			} finally {
				for (const state of providerSessionState.values()) state.close();
				await wire.server.stop(true);
			}
		}
	});
});
