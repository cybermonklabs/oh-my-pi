import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AuthStorage } from "@oh-my-pi/pi-ai";
import { OPENAI_HEADERS } from "@oh-my-pi/pi-catalog/wire/codex";
import { kNoAuth } from "@oh-my-pi/pi-coding-agent/config/model-provider-discovery";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	LiveSessionController,
	type LiveSessionControllerOptions,
	type LiveTranscript,
} from "@oh-my-pi/pi-coding-agent/live/controller";
import type { LiveServerEvent } from "@oh-my-pi/pi-coding-agent/live/protocol";
import { LiveTransport, type LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as natives from "@oh-my-pi/pi-natives";
import * as utils from "@oh-my-pi/pi-utils";

/**
 * Calls on `live.provider: openai` against a local server that speaks OpenAI's API: the real transport, and in
 * {@link liveCall} the real controller.
 */

const { logger } = utils;
const KEY = "sk-call-test/+1";
const NO_WORDS = "No words of the user were transcribed for this request. Say so, and ask the user to say it again.";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const close of closers.splice(0).reverse()) await close();
});

type WireMessage = Record<string, unknown> & { type: string };

interface ServerOptions {
	/** Answer to `POST /v1/live/sessions`; a 201 for `sessionId` by default. */
	answer?: (request: Request) => Response;
	sessionId?: string;
	/** Events the sideband sends once attached. */
	events?: object[];
	/** Called with each message omp sends on the sideband. */
	onMessage?: (message: WireMessage, socket: Bun.ServerWebSocket<undefined>) => void;
	/** Called when omp asks for the end of the call, before the final usage, with the message sent before. */
	onClose?: (last: WireMessage | undefined, socket: Bun.ServerWebSocket<undefined>) => void;
	refuseAttach?: boolean;
	/** Called when omp asks for the sideband, which opens once the answer settles. */
	holdAttach?: () => Promise<void>;
	/** Called when a sideband closes. */
	onSidebandClosed?: () => void;
}

interface LiveServer {
	posts: { headers: Headers; body: unknown }[];
	attaches: { path: string; headers: Headers }[];
	/** The messages omp sent on the sideband. */
	received: WireMessage[];
	sockets: Bun.ServerWebSocket<undefined>[];
	base: string;
	/** Resolves once omp has sent `count` messages on the sideband. */
	got(count: number): Promise<void>;
	/** Sends `event` on the sideband. */
	send(event: object): void;
}

function openAIServer(options: ServerOptions = {}): LiveServer {
	const posts: LiveServer["posts"] = [];
	const attaches: LiveServer["attaches"] = [];
	const received: WireMessage[] = [];
	const sockets: LiveServer["sockets"] = [];
	const waiting: { count: number; resolve: () => void }[] = [];
	const sessionId = options.sessionId ?? "live_1";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, srv) {
			const { pathname } = new URL(request.url);
			if (request.method === "POST" && pathname === "/v1/live/sessions") {
				posts.push({ headers: request.headers, body: await request.json() });
				return (
					options.answer?.(request) ??
					Response.json({ session: { id: sessionId }, transport: { sdp: "v=0 answer" } }, { status: 201 })
				);
			}
			const path = decodeURIComponent(pathname);
			await options.holdAttach?.();
			if (path === `/v1/live/sessions/${sessionId}/attach` && !options.refuseAttach && srv.upgrade(request)) {
				attaches.push({ path, headers: request.headers });
				return undefined;
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(socket) {
				sockets.push(socket);
				for (const event of options.events ?? []) socket.send(JSON.stringify(event));
			},
			close: () => options.onSidebandClosed?.(),
			message(socket, data) {
				const message = JSON.parse(String(data)) as WireMessage;
				received.push(message);
				if (message.type === "session.close") {
					options.onClose?.(received.at(-2), socket);
					socket.send(JSON.stringify({ type: "session.closed", event_id: "closed", usage: { seconds: 7 } }));
				}
				options.onMessage?.(message, socket);
				for (const waiter of waiting) if (received.length >= waiter.count) waiter.resolve();
			},
		},
	});
	closers.push(() => server.stop(true));
	const got = (count: number): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		if (received.length >= count) resolve();
		else waiting.push({ count, resolve });
		return promise;
	};
	const send = (event: object): void => void sockets[0]!.send(JSON.stringify(event));
	return { posts, attaches, received, sockets, got, send, base: `http://127.0.0.1:${server.port}/v1` };
}

function openAITransport(base: string | undefined, options: Partial<LiveTransportOptions> = {}) {
	const events: LiveServerEvent[] = [];
	const heard = Promise.withResolvers<void>();
	const transport = new LiveTransport({
		authStorage: {} as AuthStorage,
		provider: "openai",
		registry: { getProviderBaseUrl: () => base, getApiKeyForProvider: async () => KEY },
		sessionId: "s1",
		instructions: "Be brief.",
		sdpOffer: "v=0 offer",
		callbacks: {
			onEvent: event => {
				if (event.type === "unknown") heard.resolve();
				else events.push(event);
			},
			onLevels: () => {},
		},
		...options,
	});
	closers.push(() => transport.close());
	/** `heard` resolves at the first event the dialect does not know: {@link MARKER}, sent after the others. */
	return { transport, events, heard: heard.promise };
}

/** Sent after the events of a test, to know when they have been handled. */
const MARKER = { type: "test.marker" };

let clock = 0;

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason,
		timestamp: ++clock,
	} as unknown as AssistantMessage;
}

interface CallOptions {
	settings?: Record<string, unknown>;
	getKey?: () => Promise<string | undefined>;
	history?: AgentMessage[];
	/** The call runs on the host's own audio peer ({@link nativePeers}), not on the caller's. */
	hostAudio?: boolean;
}

/** A call the controller runs on `base`; the session stands in for the agent and records what it is asked. */
function liveCall(server: LiveServer, options: CallOptions = {}) {
	const { base } = server;
	const requests: AgentMessage[] = [];
	const transcripts: LiveTranscript[] = [];
	const asked: string[] = [];
	const usage: unknown[] = [];
	let emit: ((event: AgentSessionEvent) => void) | undefined;
	const ended = Promise.withResolvers<Error | undefined>();
	const session = {
		modelRegistry: {
			authStorage: { credentials: { hasOAuth: () => false }, keys: { get: async () => undefined } },
			getProviderBaseUrl: (provider: string) => {
				asked.push(`base of ${provider}`);
				return base;
			},
			getApiKeyForProvider: async (provider: string, sessionId?: string) => {
				asked.push(`key of ${provider} for ${sessionId}`);
				return options.getKey ? await options.getKey() : KEY;
			},
		},
		model: { provider: "anthropic" },
		settings: Settings.isolated(options.settings ?? { "live.provider": "openai" }),
		sessionId: "s1",
		messages: options.history ?? [],
		isStreaming: false,
		isRunActive: false,
		sessionManager: {
			appendCustomEntry: (_type: string, data: { event?: string }) => {
				if (data.event === "usage") usage.push(data);
				return "";
			},
		},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			emit = listener;
			return () => {
				emit = undefined;
			};
		},
		sendCustomMessage: async (message: object) => {
			requests.push({ role: "custom", display: true, timestamp: ++clock, ...message } as AgentMessage);
		},
	} as unknown as LiveSessionControllerOptions["session"];
	const controller = new LiveSessionController({
		session,
		extractAssistantText: message => {
			let text = "";
			for (const part of message.content) if (part.type === "text") text += part.text;
			return text;
		},
		...(options.hostAudio ? {} : { sdpOffer: "v=0 offer" }),
		callbacks: {
			onPhase: () => {},
			onLevels: () => {},
			onTranscript: transcript => {
				if (transcript) transcripts.push(transcript);
			},
			onTerminal: ended.resolve,
		},
	});
	closers.push(() => controller.stop());
	let marked = Promise.withResolvers<void>();
	vi.spyOn(logger, "debug").mockImplementation((_message, context) => {
		if (context?.wireType === MARKER.type) marked.resolve();
	});
	return {
		controller,
		/** The server sends `events`; resolves once omp has handled them. */
		hears: async (...events: object[]) => {
			marked = Promise.withResolvers<void>();
			for (const event of [...events, MARKER]) server.send(event);
			await marked.promise;
		},
		asked,
		usage,
		transcripts,
		ended: ended.promise,
		/** The text of each request, as the session shows it. */
		requests: () => requests.map(request => (request.role === "custom" ? request.content : request)),
		/** What the agent's model reads for each request: the notice, the conversation before it, the request. */
		agentReads: () => convertToLlm(requests).map(message => JSON.stringify(message.content)),
		emit: (event: object) => emit?.(event as AgentSessionEvent),
		/** The agent streams one message. */
		says: (message: AssistantMessage) => {
			emit?.({ type: "message_start", message } as AgentSessionEvent);
			emit?.({ type: "message_end", message } as AgentSessionEvent);
		},
	};
}

/** The longest a delegation waits for its words. */
const LONGEST_WAIT_MS = 3_000;

/** Starts a call that hears `events`, then lets every wait for words run out. */
async function callThatHears(...events: object[]) {
	const call = liveCall(openAIServer());
	await call.controller.start();
	vi.useFakeTimers();
	await call.hears(...events);
	for (const event of events) if ("delegation" in event) vi.advanceTimersByTime(LONGEST_WAIT_MS);
	return call;
}

const startError = (call: { controller: LiveSessionController }): Promise<string> =>
	call.controller.start().then(
		() => "started",
		(cause: unknown) => String(cause),
	);

let eventId = 0;

function userSaid(delta: string, start: number, end: number) {
	return {
		type: "session.input_transcript.delta",
		event_id: `event_${++eventId}`,
		delta,
		start_ms: start,
		end_ms: end,
	};
}

function voiceSaid(delta: string, start: number, end: number) {
	return { ...userSaid(delta, start, end), type: "session.output_transcript.delta" };
}

function delegated(id: string, offset: number) {
	return {
		type: "session.delegation.created",
		event_id: `event_${++eventId}`,
		offset_ms: offset,
		delegation: { id, type: "delegation", target: "client" },
	};
}

describe("where a call on OpenAI's API goes", () => {
	test("live.provider openai: the openai provider's base and key, no Codex header, no voice, no other setting's server", async () => {
		const server = openAIServer();
		const call = liveCall(server, {
			settings: {
				"live.provider": "openai",
				"live.endpoint": "http://127.0.0.1:9/v1",
				"live.apiKey": "endpoint-key",
				"live.voice": "cove",
				"live.model": "xai/grok-voice-3.0",
			},
			history: [{ role: "user", content: "Rename the flag.", timestamp: 1 } as AgentMessage],
		});
		await call.controller.start();
		expect(call.asked).toEqual(["key of openai for s1", "base of openai"]);
		expect(call.controller.sdpAnswer).toBe("v=0 answer");
		expect(server.posts.map(post => post.body)).toEqual([
			{
				session: {
					model: "gpt-live-1.1",
					instructions: expect.stringContaining("You are omp Live"),
					delegation: { type: "client" },
					input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Rename the flag." }] }],
				},
				transport: { type: "webrtc", sdp: "v=0 offer" },
			},
		]);
		expect(server.attaches.map(attach => attach.path)).toEqual(["/v1/live/sessions/live_1/attach"]);
		for (const { headers } of [server.posts[0]!, server.attaches[0]!]) {
			expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
			for (const name of [
				...Object.values(OPENAI_HEADERS),
				"x-oai-attestation",
				"openai-alpha",
				"x-session-id",
				"voice-session-id",
			]) {
				expect(headers.has(name)).toBe(false);
			}
		}
		await call.controller.stop();
		expect(call.usage).toEqual([expect.objectContaining({ provider: "openai", usage: { seconds: 7 }, final: true })]);
	});

	test("OMP_LIVE_PROVIDER picks it", async () => {
		const saved = Bun.env.OMP_LIVE_PROVIDER;
		Bun.env.OMP_LIVE_PROVIDER = "openai";
		try {
			const server = openAIServer();
			await liveCall(server, { settings: {} }).controller.start();
			expect(server.posts).toHaveLength(1);
		} finally {
			if (saved === undefined) delete Bun.env.OMP_LIVE_PROVIDER;
			else Bun.env.OMP_LIVE_PROVIDER = saved;
		}
	});

	test("control: auto never sends a call to the openai provider", async () => {
		const server = openAIServer();
		const call = liveCall(server, { settings: {} });
		expect(await startError(call)).toContain("OpenAI Codex login");
		expect(call.asked).toEqual([]);
		expect(server.posts).toEqual([]);
	});

	test("without a base URL in models.yml it goes to api.openai.com", async () => {
		const urls: string[] = [];
		const fetchSpy = vi.spyOn(globalThis, "fetch") as unknown as {
			mockImplementation(implementation: (url: unknown) => Promise<Response>): void;
		};
		fetchSpy.mockImplementation(async url => {
			urls.push(String(url));
			return new Response("stop here", { status: 401 });
		});
		await expect(openAITransport(undefined).transport.connect()).rejects.toThrow("(401): stop here");
		expect(urls).toEqual(["https://api.openai.com/v1/live/sessions"]);
	});

	test.each([undefined, kNoAuth])("without a key (%p) it opens no microphone and sends nothing", async key => {
		const server = openAIServer();
		const peers = nativePeers();
		const { transport } = openAITransport(server.base, {
			registry: { getProviderBaseUrl: () => server.base, getApiKeyForProvider: async () => key },
			sdpOffer: undefined,
		});
		await expect(transport.connect()).rejects.toThrow("the openai provider has no key");
		expect(peers).toEqual([]);
		expect(server.posts).toEqual([]);
	});

	test("a redirect is refused, so the key stays at the provider's origin", async () => {
		const elsewhere = openAIServer();
		const redirecting = openAIServer({
			answer: () => new Response(null, { status: 307, headers: { Location: `${elsewhere.base}/live/sessions` } }),
		});
		await expect(openAITransport(redirecting.base).transport.connect()).rejects.toThrow("(307): redirected to");
		expect(elsewhere.posts).toEqual([]);
	});

	test("a refused session is reported with its status and reason, and nothing attaches", async () => {
		const server = openAIServer({
			answer: () => Response.json({ error: { message: "this key may not use gpt-live-1.1" } }, { status: 403 }),
		});
		await expect(openAITransport(server.base).transport.connect()).rejects.toThrow(
			/GPT-Live session failed \(403\).*may not use/,
		);
		expect(server.attaches).toEqual([]);
	});

	test.each([
		["no session id", { session: {}, transport: { sdp: "v=0 answer" } }, "no valid session id"],
		["an id that moves the attach path", { session: { id: ".." }, transport: { sdp: "v=0" } }, "no valid session id"],
		["no SDP answer", { session: { id: "live_1" }, transport: {} }, "no SDP answer"],
	])("a 201 with %s is refused, and nothing attaches", async (_name, body, reason) => {
		const server = openAIServer({ answer: () => Response.json(body, { status: 201 }) });
		await expect(openAITransport(server.base).transport.connect()).rejects.toThrow(reason);
		expect(server.attaches).toEqual([]);
	});

	test("an answer over 256 KiB is refused, and nothing attaches", async () => {
		const sdp = `v=0 ${"a".repeat(300 * 1024)}`;
		const server = openAIServer({
			answer: () => Response.json({ session: { id: "live_1" }, transport: { sdp } }, { status: 201 }),
		});
		await expect(openAITransport(server.base).transport.connect()).rejects.toThrow("answer is over 262144 bytes");
		expect(server.attaches).toEqual([]);
	});

	test("a session id with `.` and `:` is taken as it is", async () => {
		const server = openAIServer({ sessionId: "sess.1:a" });
		await openAITransport(server.base).transport.connect();
		expect(server.attaches.map(attach => attach.path)).toEqual(["/v1/live/sessions/sess.1:a/attach"]);
	});
});

test("a sideband that opens while the call closes is closed, not kept", async () => {
	const attachAsked = Promise.withResolvers<void>();
	const attach = Promise.withResolvers<void>();
	const sidebandClosed = Promise.withResolvers<string>();
	const server = openAIServer({
		holdAttach: () => {
			attachAsked.resolve();
			return attach.promise;
		},
		onSidebandClosed: () => sidebandClosed.resolve("closed"),
	});
	const mediaClosing = Promise.withResolvers<void>();
	const mediaClosed = Promise.withResolvers<void>();
	nativePeers(undefined, async () => {
		mediaClosing.resolve();
		await mediaClosed.promise;
	});
	const { transport } = openAITransport(server.base, { sdpOffer: undefined });
	const connecting = transport.connect().then(
		() => "connected",
		() => "failed",
	);
	await attachAsked.promise;
	const closing = transport.close();
	await mediaClosing.promise;
	attach.resolve();
	const sideband = await Promise.race([sidebandClosed.promise, Bun.sleep(3_000).then(() => "still open")]);
	mediaClosed.resolve();
	await closing;
	expect(sideband).toBe("closed");
	expect(await connecting).toBe("failed");
});

describe("the requests of a call on OpenAI's API", () => {
	test("each holds the user's words before its delegation, also when they arrive after it", async () => {
		const call = await callThatHears(
			delegated("d1", 1_300),
			userSaid("deploy main", 900, 1_200),
			voiceSaid("On it.", 1_500, 1_900),
			delegated("d2", 2_600),
			userSaid("and run the tests", 2_000, 2_500),
			delegated("d3", 4_000),
		);
		expect(call.requests()).toEqual(["deploy main", "and run the tests", NO_WORDS]);
	});

	test("words that come in pieces after the delegation all join it", async () => {
		const call = liveCall(openAIServer());
		await call.controller.start();
		vi.useFakeTimers();
		await call.hears(delegated("d1", 5_000));
		for (const [delta, start] of [
			["deploy", 4_000],
			[" main", 4_300],
			[" to staging", 4_600],
		] as const) {
			vi.advanceTimersByTime(700);
			await call.hears(userSaid(delta, start, start + 300));
		}
		vi.advanceTimersByTime(899);
		expect(call.requests()).toEqual([]);
		// Three seconds after the delegation, although the last words came less than one ago.
		vi.advanceTimersByTime(1);
		expect(call.requests()).toEqual(["deploy main to staging"]);
	});

	test("two delegations at one offset both become requests; the words go with the first", async () => {
		const call = await callThatHears(
			userSaid("check the build", 100, 900),
			userSaid(" and test", 900, 1_100),
			delegated("d1", 1_000),
			delegated("d2", 1_000),
		);
		expect(call.requests()).toEqual(["check the build and test", NO_WORDS]);
	});

	test("a second delegation without new words does not ask for the first one's work again", async () => {
		const call = await callThatHears(
			userSaid("check the build", 100, 900),
			delegated("d1", 1_000),
			voiceSaid("Checking.", 1_100, 1_400),
			delegated("d2", 5_000),
		);
		expect(call.requests()).toEqual(["check the build", NO_WORDS]);
	});

	test("the voice speaking past a delegation does not send it before the user's words", async () => {
		const call = await callThatHears(
			userSaid("thanks", 100, 400),
			voiceSaid("You're welcome.", 500, 1_000),
			delegated("d1", 5_000),
			voiceSaid("On it.", 5_100, 5_400),
			userSaid("deploy main", 4_000, 4_400),
			userSaid(" and run the tests", 4_400, 4_900),
		);
		expect(call.requests()).toEqual(["deploy main and run the tests"]);
		// Both speakers' words since the previous request come with it.
		expect(call.agentReads()[0]).toMatch(/User: thanks.*You \(spoken\): You're welcome\./);
	});

	test("words spoken after the offset open the next request; ones transcribed too late reach the agent as conversation", async () => {
		const call = await callThatHears(
			userSaid("deploy main", 4_000, 4_800),
			delegated("d1", 5_000),
			userSaid(" next", 5_100, 5_500),
			userSaid(" LATE", 4_800, 4_900),
			delegated("d2", 9_000),
			userSaid(" second", 8_000, 9_200),
		);
		expect(call.requests()).toEqual(["deploy main", "next second"]);
		expect(call.agentReads()[1]).toContain("LATE");
	});

	test("words already transcribed past the offset stay for the next request", async () => {
		const call = await callThatHears(
			userSaid("deploy main", 4_000, 4_800),
			userSaid(" and then", 5_100, 5_400),
			delegated("d1", 5_000),
			userSaid(" run the tests", 5_400, 6_100),
			delegated("d2", 6_000),
		);
		expect(call.requests()).toEqual(["deploy main", "and then run the tests"]);
	});

	test("words of more than a minute before a delegation are not its request", async () => {
		const call = await callThatHears(
			userSaid("tell me a joke", 0, 900),
			voiceSaid("Why did it fail?", 1_000, 2_500),
			delegated("d1", 71_000),
		);
		expect(call.requests()).toEqual([NO_WORDS]);
		expect(call.agentReads()[0]).toContain("tell me a joke");
	});

	test("words without timing join the next delegation, before or after it arrives", async () => {
		const untimed = (delta: string) => ({ type: "session.input_transcript.delta", delta });
		const call = await callThatHears(untimed("deploy"), delegated("d1", 5_000), untimed(" main"));
		expect(call.requests()).toEqual(["deploy main"]);
	});

	test("no word is dropped, however long the user speaks and however often the voice says mm-hm", async () => {
		const events: object[] = [];
		const said: string[] = [];
		for (let part = 0; part < 40; part++) {
			const start = part * 5_000;
			said.push(`point ${part} is ${`word${part} `.repeat(15).trim()}`);
			events.push(userSaid(said[part]!, start, start + 3_000), voiceSaid("Mm-hm.", start + 3_300, start + 3_600));
		}
		const long = `${"finally ".repeat(1_500)}😀 deploy`;
		events.push(userSaid(long, 200_000, 260_000), delegated("d1", 260_000));
		const call = await callThatHears(...events);
		expect(call.requests()).toEqual([long]);
		for (const words of said) expect(call.agentReads()[0]).toContain(words);
	});

	test("a bare yes comes with the voice's question, and the agent is told that it reads speech and answers aloud", async () => {
		const call = await callThatHears(
			voiceSaid("Shall I deploy?", 0, 900),
			userSaid("Yes.", 1_100, 1_400),
			delegated("d1", 1_400),
		);
		expect(call.requests()).toEqual(["Yes."]);
		const [reads] = call.agentReads();
		expect(reads).toContain("You (spoken): Shall I deploy?");
		expect(reads).toContain("Speech transcripts may contain mistakes");
		expect(reads).toContain("short spoken prose");
	});

	test("a second yes is a new line of the transcript and a new request", async () => {
		const call = await callThatHears(
			userSaid("yes", 0, 300),
			delegated("d1", 300),
			voiceSaid("Done. Tests too?", 400, 1_500),
			userSaid("yes", 2_000, 2_300),
			delegated("d2", 2_300),
		);
		expect(call.requests()).toEqual(["yes", "yes"]);
		const lines = call.transcripts.filter(line => line.role === "user" && line.final);
		expect(lines.map(({ turn, text }) => [turn, text])).toEqual([
			[1, "yes"],
			[2, "yes"],
		]);
	});

	test("the sideband repeats the last seconds of the data channel; each event counts once", async () => {
		const first = userSaid("deploy", 0, 100);
		const server = openAIServer({ events: [first, userSaid(" main", 100, 200), MARKER] });
		const peers = nativePeers(peer => peer.emit(first));
		const { transport, events, heard } = openAITransport(server.base, { sdpOffer: undefined });
		await transport.connect();
		await heard;
		peers[0]!.emit(userSaid(" now", 200, 300));
		expect(events).toEqual([
			{ type: "input_transcript.added", item: { text: "deploy" } },
			{ type: "input_transcript.added", item: { text: "deploy main" } },
		]);
	});

	test("a closed call hands over no delegation that still waited for its words", async () => {
		const server = openAIServer();
		const { transport, events, heard } = openAITransport(server.base);
		await transport.connect();
		vi.useFakeTimers();
		for (const event of [userSaid("deploy", 100, 400), delegated("d1", 5_000), MARKER]) server.send(event);
		await heard;
		await transport.close();
		vi.advanceTimersByTime(LONGEST_WAIT_MS);
		expect(events.filter(event => event.type === "delegation.created")).toEqual([]);
	});
});

describe("what the voice is told on OpenAI's API", () => {
	const asked = [userSaid("is CI green", 100, 900), delegated("d1", 900)];
	const appends = (received: WireMessage[]) =>
		received
			.filter(message => message.type !== "session.close")
			.map(({ type, delegation_id, content }) => [type, delegation_id, String(content).split("\n").at(-1)]);

	test("progress as silent thinking, the answer as speech, and later news of the same run as speech", async () => {
		const server = openAIServer();
		const call = liveCall(server);
		await call.controller.start();
		await call.hears(...asked);
		call.emit({ type: "agent_start" });
		call.says(assistant("Reading the checks.", "toolUse"));
		const answer = assistant("Still running; I will tell you.");
		call.says(answer);
		call.emit({ type: "agent_pause", messages: [answer], yielded: true });
		const news = assistant("CI is green.");
		call.emit({ type: "agent_start" });
		call.says(news);
		call.emit({ type: "agent_end", messages: [answer, news] });
		await server.got(3);
		expect(appends(server.received)).toEqual([
			["session.thinking.append", "d1", "Reading the checks."],
			["session.commentary.append", "d1", "Still running; I will tell you."],
			["session.commentary.append", null, "CI is green."],
		]);
	});

	test("the answer to a request made right before the audio route changes", async () => {
		const server = openAIServer();
		nativePeers();
		const call = liveCall(server, { hostAudio: true });
		await call.controller.start();
		await call.hears(...asked);
		await call.controller.switchRoute({ kind: "host" });
		const answer = assistant("Yes, it is green.");
		call.emit({ type: "agent_start" });
		call.says(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		await server.got(2);
		expect(appends(server.received)).toEqual([["session.commentary.append", null, "Yes, it is green."]]);
	});

	test("not the answer of a run that no spoken request started", async () => {
		const server = openAIServer();
		const call = liveCall(server);
		await call.controller.start();
		await call.hears(...asked);
		const answer = assistant("CI is green.");
		call.says(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		// Another agent's message starts a run of its own.
		const reply = assistant("Thanks, noted.");
		call.emit({ type: "agent_start" });
		call.says(reply);
		call.emit({ type: "agent_end", messages: [reply] });
		await server.got(1);
		await call.controller.stop();
		expect(appends(server.received)).toEqual([["session.commentary.append", "d1", "CI is green."]]);
	});

	test("a refused progress note and an error about nothing omp sent leave the call open; a refused answer ends it", async () => {
		const server = openAIServer({
			onMessage: (message, socket) => {
				if (message.type === "session.close") return;
				const error = { message: `refused ${message.type}`, client_event_id: message.event_id };
				socket.send(JSON.stringify({ type: "error", error }));
			},
		});
		const warn = vi.spyOn(logger, "warn");
		const call = liveCall(server);
		let ended = false;
		void call.ended.then(() => {
			ended = true;
		});
		await call.controller.start();
		await call.hears({ type: "error", error: { message: "about nothing omp sent" } }, ...asked);
		call.says(assistant("Reading the checks.", "toolUse"));
		await server.got(1);
		await call.hears();
		expect(JSON.stringify(warn.mock.calls)).toContain("refused session.thinking.append");
		expect(JSON.stringify(warn.mock.calls)).toContain("about nothing omp sent");
		expect(ended).toBe(false);
		const answer = assistant("CI is green.");
		call.says(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		expect(String(await call.ended)).toContain(
			"GPT-Live refused the agent's answer: refused session.commentary.append",
		);
	});

	test("an answer that the end of the call overtakes does not cost the final usage", async () => {
		const server = openAIServer({
			onClose: (last, socket) => {
				const error = { message: "the session is closing", client_event_id: last?.event_id };
				socket.send(JSON.stringify({ type: "error", error }));
			},
		});
		const call = liveCall(server);
		await call.controller.start();
		await call.hears(...asked);
		const answer = assistant("CI is green.");
		call.says(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		await server.got(1);
		await call.controller.stop();
		expect(await call.ended).toBeUndefined();
		expect(call.usage).toEqual([expect.objectContaining({ usage: { seconds: 7 }, final: true })]);
	});

	test("copies of the call's audio and receipts of messages leave no log line", async () => {
		const call = liveCall(openAIServer());
		await call.controller.start();
		await call.hears(
			{ type: "session.input_audio.append", audio: "AAAA" },
			{ type: "session.output_audio.delta", delta: "AAAA", start_ms: 0, end_ms: 20 },
			{ type: "session.commentary.appended", client_event_id: "omp_spoken_1" },
			{ type: "session.thinking.appended", client_event_id: "omp_silent_2" },
		);
		expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toContain("session.");
	});

	test("a sideband that closes ends the call with the reason", async () => {
		const server = openAIServer();
		const call = liveCall(server);
		await call.controller.start();
		server.sockets[0]!.close(1011, "gone");
		expect(String(await call.ended)).toContain("GPT-Live sideband closed (1011): gone");
	});
});

describe("the key is in no error and no log line", () => {
	const bearer = (request: Request) => request.headers.get("authorization") ?? "";
	const logged = () => {
		const spies = (["error", "warn", "info", "debug"] as const).map(level => vi.spyOn(logger, level));
		return () => JSON.stringify(spies.map(spy => spy.mock.calls));
	};

	test.each([
		[
			"a refused session's body",
			{ answer: (request: Request) => Response.json({ error: `bad header ${bearer(request)}` }, { status: 401 }) },
			"Bearer [key]",
		],
		[
			"a body cut in the middle of the key",
			{ answer: (request: Request) => new Response(`${"x".repeat(2_030)} ${bearer(request)}`, { status: 401 }) },
			"(401)",
		],
		[
			"a redirect's address",
			{
				answer: (request: Request) =>
					new Response(null, {
						status: 307,
						headers: { Location: `https://elsewhere.example/?a=${encodeURIComponent(bearer(request))}` },
					}),
			},
			"[key]",
		],
		["a session id", { sessionId: `live-${KEY}`, refuseAttach: true }, "GPT-Live sideband"],
	] satisfies [string, ServerOptions, string][])("from %s", async (_name, options, shown) => {
		const logs = logged();
		// The backoff between the sideband's attempts.
		vi.spyOn(utils, "sleepLong").mockResolvedValue();
		const error = await startError(liveCall(openAIServer(options)));
		expect(error).toContain(shown);
		for (const text of [error, logs()]) {
			expect(text).not.toContain("sk-call");
			expect(text).not.toContain(encodeURIComponent(KEY));
		}
	});

	test("from the sideband's close reason", async () => {
		const server = openAIServer();
		const call = liveCall(server);
		await call.controller.start();
		server.sockets[0]!.close(1011, `bad bearer ${KEY}`);
		expect(String(await call.ended)).toContain("closed (1011): bad bearer [key]");
	});

	test("from an error the call survives, and from the one that ends it", async () => {
		const logs = logged();
		const server = openAIServer({
			onMessage: (message, socket) => {
				if (message.type !== "session.commentary.append") return;
				const error = { message: `bad bearer ${KEY}`, client_event_id: message.event_id };
				socket.send(JSON.stringify({ type: "error", error }));
			},
		});
		const call = liveCall(server);
		await call.controller.start();
		await call.hears(
			{ type: "error", error: { message: `bad bearer ${KEY}` } },
			userSaid("is CI green", 100, 900),
			delegated("d1", 900),
		);
		const answer = assistant("CI is green.");
		call.says(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		expect(String(await call.ended)).toContain("bad bearer [key]");
		expect(logs()).toContain("the call goes on");
		expect(logs()).not.toContain("sk-call");
	});
});

/** A stand-in for the native media peer; `emit` delivers an event on its data channel. */
interface NativePeer {
	emit(event: unknown): void;
}

/** Replaces the native media peer; `onOpen` runs when its data channel opens. */
function nativePeers(
	onOpen: (peer: NativePeer) => void = () => {},
	onClose: () => Promise<void> = async () => {},
): NativePeer[] {
	const made: NativePeer[] = [];
	// bun's spyOn types a class export's implementation as `never`; a plain constructible function suffices.
	const spy = vi.spyOn(natives, "LiveWebRtcPeer") as unknown as {
		mockImplementation(implementation: (onEvent: (error: Error | null, payload: string) => void) => object): void;
	};
	spy.mockImplementation(function (onEvent) {
		const peer = {
			emit: (event: unknown) => onEvent(null, JSON.stringify(event)),
			createOffer: async () => "v=0 native offer",
			acceptAnswer: async () => {},
			waitForOpen: async () => onOpen(peer),
			setMuted: () => {},
			stats: () => ({}),
			close: onClose,
		};
		made.push(peer);
		return peer;
	});
	return made;
}
