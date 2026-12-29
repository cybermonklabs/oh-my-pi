import * as natives from "@oh-my-pi/pi-natives";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { LIVE_DELEGATION_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";

/**
 * A live call spends the session's money, so it reads the session's cost gate: in the step that opens the call,
 * before each message that asks the live model for a response (`session.close` excepted), and on every event of the
 * call and of the session. Both routes run whole: the controller with the real transport, against a local server
 * speaking the route's API. GPT-Live (`live.provider: openai`) signals and attaches to that server; Codex signals
 * through a stubbed `fetch` and its sideband socket is pointed at the server. The session's gate has a $1 cap and
 * starts at $0.50; recording $0.60 crosses the cap.
 */

type Provider = "openai" | "codex";

const KEY = "sk-cost-cap-test";
const CODEX_CALL_ID = "rtc_costcap1";
/** What the controller's answer to a delegation is called on each route's wire. */
const ANSWER_TYPE: Record<Provider, string> = {
	openai: "session.commentary.append",
	codex: "delegation.context.append",
};

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

/** The local server both routes talk to, and what omp sent it. */
interface LiveServer {
	port: number | undefined;
	posts: unknown[];
	upgrades: string[];
	/** The type of each message omp wrote on the sideband, in order. */
	sent: string[];
	/** Settles when omp writes `session.close` on the sideband. */
	closeSent: Promise<void>;
	/** Settles when omp writes its first message on the sideband. */
	firstSent: Promise<void>;
	/** Frames the server sends on each sideband once it opens. */
	sendOnOpen(frames: unknown[]): void;
	/** Sends `frame` on every open sideband. */
	push(frame: unknown): void;
}

/** A local server for both routes: GPT-Live's session request, and a sideband socket on any path. */
function liveServer(): LiveServer {
	const posts: unknown[] = [];
	const upgrades: string[] = [];
	const sent: string[] = [];
	const closeSent = Promise.withResolvers<void>();
	const firstSent = Promise.withResolvers<void>();
	const sockets: Array<{ send(data: string): unknown }> = [];
	let frames: unknown[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, srv) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname === "/v1/live/sessions") {
				posts.push(await request.json());
				return Response.json({ session: { id: "live_1" }, transport: { sdp: "v=0 answer" } }, { status: 201 });
			}
			if (srv.upgrade(request)) {
				upgrades.push(url.pathname);
				return undefined;
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(socket) {
				sockets.push(socket);
				for (const frame of frames) socket.send(JSON.stringify(frame));
			},
			message(_socket, data) {
				const parsed: unknown = JSON.parse(String(data));
				const type = parsed && typeof parsed === "object" && "type" in parsed ? String(parsed.type) : "";
				sent.push(type);
				firstSent.resolve();
				if (type === "session.close") closeSent.resolve();
			},
		},
	});
	cleanups.push(() => {
		server.stop(true);
	});
	return {
		port: server.port,
		posts,
		upgrades,
		sent,
		closeSent: closeSent.promise,
		firstSent: firstSent.promise,
		sendOnOpen(next) {
			frames = next;
		},
		push(frame) {
			for (const socket of sockets) socket.send(JSON.stringify(frame));
		},
	};
}

/**
 * The route's credentials and signaling. For Codex: an in-memory auth store holding a ChatGPT OAuth credential, a
 * stubbed `fetch` answering the signaling POST (counted), and the sideband's `wss://api.openai.com` socket opened on
 * the local server instead.
 */
async function route(provider: Provider, server: LiveServer) {
	const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageFetch: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
	});
	cleanups.push(() => authStorage.close());
	if (provider === "openai") return { authStorage, signals: () => server.posts.length };

	await authStorage.credentials.set("openai-codex", {
		type: "oauth",
		access: "codex-access-token",
		refresh: "codex-refresh-token",
		expires: Date.now() + 3_600_000,
		accountId: "acct-cost-cap",
	});
	let signals = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
		const url = input instanceof Request ? input.url : String(input);
		if (!url.includes("/codex/realtime/calls")) return new Response("unexpected", { status: 404 });
		signals += 1;
		return new Response("v=0 answer", {
			status: 201,
			headers: { Location: `/v1/realtime/calls/${CODEX_CALL_ID}` },
		});
	}) as unknown as typeof fetch);
	const RealWebSocket = globalThis.WebSocket;
	globalThis.WebSocket = new Proxy(RealWebSocket, {
		construct(target, [url, options]) {
			const local = String(url).replace("wss://api.openai.com", `ws://127.0.0.1:${server.port}`);
			return Reflect.construct(target, [local, options]);
		},
	});
	cleanups.push(() => {
		globalThis.WebSocket = RealWebSocket;
	});
	return { authStorage, signals: () => signals };
}

/** The frames that hand the agent one delegated request on `provider`'s wire. */
function delegationFrames(provider: Provider): unknown[] {
	if (provider === "codex") {
		return [
			{
				type: "delegation.created",
				item: {
					type: "delegation",
					target: "client",
					id: "item_1",
					content: [{ type: "input_text", text: "is CI green" }],
				},
			},
		];
	}
	return [
		{ type: "session.input_transcript.delta", event_id: "t1", delta: "is CI green", start_ms: 100, end_ms: 1_200 },
		{
			type: "session.delegation.created",
			event_id: "d1",
			offset_ms: 1_000,
			delegation: { id: "item_1", type: "delegation", target: "client" },
		},
	];
}

/** A server event that asks omp for nothing: the user's words. */
function userWords(provider: Provider): unknown {
	return provider === "codex"
		? { type: "input_transcript.added", item: { text: "hello" } }
		: { type: "session.input_transcript.delta", event_id: "t9", delta: "hello", start_ms: 3_000, end_ms: 3_300 };
}

/**
 * A call on `provider` whose stand-in session has a real cost gate. With `nativeAudio`, omp records the microphone
 * and owns the WebRTC peer (no caller SDP offer); the test stubs both. `atTerminal` runs inside the terminal callback.
 */
async function liveCall(provider: Provider, server: LiveServer, nativeAudio = false, atTerminal?: () => void) {
	const { authStorage, signals } = await route(provider, server);
	const settings = Settings.isolated({ "live.provider": provider, "session.maxCost": 1 });
	const gate = new CostGate(settings, 0.5, () => {});
	const turns: string[] = [];
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	const session = {
		modelRegistry: {
			authStorage,
			getProviderBaseUrl: () => `http://127.0.0.1:${server.port}/v1`,
			getApiKeyForProvider: async () => KEY,
		},
		settings,
		sessionId: "s1",
		costGate: gate,
		subscribe: (next: (event: AgentSessionEvent) => void) => {
			listener = next;
			return () => {
				listener = undefined;
			};
		},
		sendCustomMessage: async (message: { customType?: string; content?: unknown }) => {
			if (message.customType === LIVE_DELEGATION_MESSAGE_TYPE) turns.push(String(message.content));
			return false;
		},
	} as unknown as LiveSessionControllerOptions["session"];
	const ended = Promise.withResolvers<Error | undefined>();
	let endedWith: Error | undefined | "open" = "open";
	const controller = new LiveSessionController({
		session,
		extractAssistantText: () => "CI is green.",
		sdpOffer: nativeAudio ? undefined : "v=0 offer",
		callbacks: {
			onPhase: () => {},
			onLevels: () => {},
			onTranscript: () => {},
			onTerminal: error => {
				atTerminal?.();
				endedWith = error;
				ended.resolve(error);
			},
		},
	});
	cleanups.push(() => controller.stop());
	return {
		controller,
		gate,
		turns,
		signals,
		ended: ended.promise,
		/** Whether the call is still open (no terminal callback yet). */
		open: () => endedWith === "open",
		/** The agent's turn ends: the controller sends its answer to the call. */
		answer: () =>
			listener?.({
				type: "agent_end",
				isTerminal: true,
				messages: [{ role: "assistant" }],
			} as unknown as AgentSessionEvent),
		/** A session event that asks the call for nothing: an assistant message that ended its turn. */
		sessionEvent: () =>
			listener?.({
				type: "message_end",
				message: { role: "assistant", stopReason: "stop" },
			} as unknown as AgentSessionEvent),
	};
}

/** Waits until `check` holds, for at most `ms`; the test's own expectations say what went wrong. */
async function until(check: () => boolean, ms = 4_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await Bun.sleep(10);
}

/**
 * `promise`'s value, or `"no answer"` after `ms`. A passing run settles on the promise itself; the bound only ends a
 * run in which the call never ends or the message never reaches the server.
 */
function within<T>(promise: Promise<T>, ms = 3_000): Promise<T | "no answer"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "no answer" as const)]);
}

describe.each(["openai", "codex"] as const)("a %s live call and the session's cost cap", provider => {
	test("a session at its cap opens no call: the start rejects with CostCapError and nothing is signaled", async () => {
		const server = liveServer();
		const call = await liveCall(provider, server);
		call.gate.record(0.6);

		const error = await call.controller.start().then(
			() => undefined,
			(cause: unknown) => cause,
		);

		expect(call.signals()).toBe(0);
		expect(server.upgrades).toEqual([]);
		expect(error).toBeInstanceOf(CostCapError);
		expect(String(error)).toContain("Cost cap reached:");
	}, 10_000);

	test("below the cap the call is signaled once and its sideband attached", async () => {
		const server = liveServer();
		const call = await liveCall(provider, server);

		await call.controller.start();

		expect(call.signals()).toBe(1);
		expect(server.upgrades).toHaveLength(1);
		expect(call.open()).toBe(true);
	}, 10_000);

	test("below the cap the agent's answer goes out once and the call stays open", async () => {
		const server = liveServer();
		server.sendOnOpen(delegationFrames(provider));
		const call = await liveCall(provider, server);
		await call.controller.start();
		await until(() => call.turns.length >= 1);

		call.answer();

		expect(await within(server.firstSent)).toBeUndefined();
		expect(server.sent).toEqual([ANSWER_TYPE[provider]]);
		expect(call.open()).toBe(true);
	}, 10_000);

	test("a cap crossed after the answer was queued, before it is written: nothing asks, the call ends with CostCapError, session.close still goes out", async () => {
		const server = liveServer();
		server.sendOnOpen(delegationFrames(provider));
		const call = await liveCall(provider, server);
		await call.controller.start();
		await until(() => call.turns.length >= 1);

		// The agent's answer is read and queued with the session below its cap; its cost lands before the write.
		call.answer();
		call.gate.record(0.6);
		const ended = await within(call.ended);
		await within(server.closeSent);

		expect(server.sent).toEqual(["session.close"]);
		expect(ended).toBeInstanceOf(CostCapError);
	}, 10_000);

	test("a cap crossed before the agent's answer: the answer is not sent, the call ends with CostCapError, session.close still goes out", async () => {
		const server = liveServer();
		server.sendOnOpen(delegationFrames(provider));
		const call = await liveCall(provider, server);
		await call.controller.start();
		await until(() => call.turns.length >= 1);

		call.gate.record(0.6);
		call.answer();
		const ended = await within(call.ended);
		await within(server.closeSent);

		expect(server.sent).toEqual(["session.close"]);
		expect(ended).toBeInstanceOf(CostCapError);
	}, 10_000);

	test("a cap crossed with no ask: the next server event ends the call with CostCapError", async () => {
		const server = liveServer();
		const call = await liveCall(provider, server);
		await call.controller.start();

		call.gate.record(0.6);
		server.push(userWords(provider));
		const ended = await within(call.ended);
		await within(server.closeSent);

		expect(ended).toBeInstanceOf(CostCapError);
		expect(server.sent).toEqual(["session.close"]);
	}, 10_000);

	test("a cap crossed with no ask: the next session event ends the call with CostCapError", async () => {
		const server = liveServer();
		const call = await liveCall(provider, server);
		await call.controller.start();

		call.gate.record(0.6);
		call.sessionEvent();
		const ended = await within(call.ended);
		await within(server.closeSent);

		expect(ended).toBeInstanceOf(CostCapError);
		expect(server.sent).toEqual(["session.close"]);
	}, 10_000);
});

describe.each(["openai", "codex"] as const)("%s microphone audio and the session's cost cap", provider => {
	test("frames reach the peer below the cap; once it is crossed, the next frame ends the call instead", async () => {
		const server = liveServer();
		let microphone: ((error: Error | null, samples: Float32Array) => void) | undefined;
		const peerAudio = vi.fn();
		// bun's spyOn types a class export's implementation as `never`; a plain function (called with `new`) stands in.
		const captureSpy = vi.spyOn(natives, "AudioCapture") as unknown as {
			mockImplementation(
				implementation: (rate: number, callback: (error: Error | null, samples: Float32Array) => void) => object,
			): void;
		};
		captureSpy.mockImplementation(function (_rate, callback) {
			microphone = callback;
			return { stop: () => {} };
		});
		const peerSpy = vi.spyOn(natives, "LiveWebRtcPeer") as unknown as {
			mockImplementation(implementation: () => object): void;
		};
		peerSpy.mockImplementation(function () {
			return {
				createOffer: async () => "v=0 offer",
				acceptAnswer: async () => {},
				waitForOpen: async () => {},
				setMuted: () => {},
				pushAudio: peerAudio,
				close: async () => {},
			};
		});
		const call = await liveCall(provider, server, true);
		await call.controller.start();
		expect(call.open()).toBe(true);
		expect(microphone).toBeDefined();

		microphone?.(null, new Float32Array([0.5]));
		expect(peerAudio).toHaveBeenCalledTimes(1);
		expect(server.sent).toEqual([]);

		call.gate.record(0.75);
		microphone?.(null, new Float32Array([0.6]));
		expect(peerAudio).toHaveBeenCalledTimes(1);
		expect(await within(call.ended)).toBeInstanceOf(CostCapError);
		await within(server.closeSent);
		expect(server.sent).toEqual(["session.close"]);
	}, 10_000);

	test.each([
		["the cap", true],
		["a stop", false],
	] as const)(
		"whoever hears the end finds the peer closed (the call ended by %s)",
		async (_label, capped) => {
			const server = liveServer();
			let microphone: ((error: Error | null, samples: Float32Array) => void) | undefined;
			const captureSpy = vi.spyOn(natives, "AudioCapture") as unknown as {
				mockImplementation(
					implementation: (rate: number, callback: (error: Error | null, samples: Float32Array) => void) => object,
				): void;
			};
			captureSpy.mockImplementation(function (_rate, callback) {
				microphone = callback;
				return { stop: () => {} };
			});
			const peerClose = vi.fn(async () => {});
			const peerSpy = vi.spyOn(natives, "LiveWebRtcPeer") as unknown as {
				mockImplementation(implementation: () => object): void;
			};
			peerSpy.mockImplementation(function () {
				return {
					createOffer: async () => "v=0 offer",
					acceptAnswer: async () => {},
					waitForOpen: async () => {},
					setMuted: () => {},
					pushAudio: () => {},
					close: peerClose,
				};
			});
			let peerClosedAtTerminal: boolean | undefined;
			const call = await liveCall(provider, server, true, () => {
				peerClosedAtTerminal = peerClose.mock.calls.length > 0;
			});
			await call.controller.start();
			expect(microphone).toBeDefined();

			if (capped) {
				call.gate.record(0.75);
				microphone?.(null, new Float32Array([0.6]));
				expect(await within(call.ended)).toBeInstanceOf(CostCapError);
			} else {
				await call.controller.stop();
				expect(await within(call.ended)).toBeUndefined();
			}
			await call.controller.stop();

			expect(peerClose).toHaveBeenCalledTimes(1);
			expect(peerClosedAtTerminal).toBe(true);
		},
		10_000,
	);
});
