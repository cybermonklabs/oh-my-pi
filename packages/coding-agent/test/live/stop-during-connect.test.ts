import { afterEach, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
import { RpcLiveBridge } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-live";
import type { RpcLiveFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

const STOPPED = "Live call did not start: The live call was stopped while it connected";
const STOPPED_FRAMES: RpcLiveFrame[] = [{ type: "live_phase", phase: "connecting" }, { type: "live_end" }];

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** Where a connect hangs until it is stopped: the key's lookup, the session request, or the sideband's attach. */
type Hold = "key" | "session" | "attach";

interface HeldServer {
	posts: string[];
	/** Types of the messages omp sent on the sideband. */
	messages: unknown[];
	base: string;
	/** Resolves once the first call hangs. */
	reached: Promise<void>;
	/** Resolves once omp has given up the hanging session request. */
	requestAborted: Promise<void>;
	getKey: () => Promise<string>;
}

/** OpenAI's API on a local port. `hold` makes the first call hang there. */
function openAIServer(hold: Hold): HeldServer {
	const reached = Promise.withResolvers<void>();
	const requestAborted = Promise.withResolvers<void>();
	const never = new Promise<never>(() => {});
	let held = false;
	/** Whether this is the first time a call gets to `point`, and it hangs there. */
	const hangs = (point: Hold): boolean => {
		if (held || point !== hold) return false;
		held = true;
		reached.resolve();
		return true;
	};
	const posts: string[] = [];
	const messages: unknown[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request, srv) {
			const { pathname } = new URL(request.url);
			if (request.method === "POST" && pathname === "/v1/live/sessions") {
				posts.push(pathname);
				if (hangs("session")) {
					request.signal.addEventListener("abort", () => requestAborted.resolve(), { once: true });
					await never;
				}
				return Response.json({ session: { id: "live_1" }, transport: { sdp: "v=0 answer" } }, { status: 201 });
			}
			if (hangs("attach")) await never;
			return srv.upgrade(request) ? undefined : new Response("not found", { status: 404 });
		},
		websocket: {
			message(socket, message) {
				const { type } = JSON.parse(String(message));
				messages.push(type);
				if (type === "session.close") {
					socket.send(JSON.stringify({ type: "session.closed", usage: { seconds: 1 } }));
				}
			},
		},
	});
	closers.push(() => server.stop(true));
	return {
		posts,
		messages,
		base: `http://127.0.0.1:${server.port}/v1`,
		reached: reached.promise,
		requestAborted: requestAborted.promise,
		getKey: async () => {
			if (hangs("key")) await never;
			return "sk-test";
		},
	};
}

/** `/live` over the real bridge, controller and transport, run as an RPC prompt runs it: the connect in the background. */
function typedLive(server: HeldServer) {
	const session = {
		modelRegistry: {
			authStorage: {},
			getProviderBaseUrl: () => server.base,
			getApiKeyForProvider: server.getKey,
		},
		settings: Settings.isolated({ "live.provider": "openai" }),
		sessionId: "s1",
		messages: [],
		sessionManager: { appendCustomEntry: () => "" },
		subscribe: () => () => {},
	} as unknown as AgentSession;
	const frames: RpcLiveFrame[] = [];
	const bridge = new RpcLiveBridge(
		session,
		frame => frames.push(frame),
		// Signaling only: a caller-owned peer opens no microphone.
		options => new LiveSessionController({ ...options, sdpOffer: "v=0 offer" }),
	);
	closers.push(() => bridge.stop());
	const lines: string[] = [];
	const abort = new AbortController();
	let connecting: Promise<void> = Promise.resolve();
	const runtime = {
		live: bridge,
		output: (text: string) => void lines.push(text),
		signal: abort.signal,
		runCommandInBackground: (task: () => Promise<void>) => {
			connecting = task();
		},
	} as unknown as SlashCommandRuntime;
	const type = (line: string) => executeAcpBuiltinSlashCommand(line, runtime);
	return { bridge, frames, lines, abort, type, connected: () => connecting };
}

test.each(["key", "session", "attach"] as const)(
	"/live off while a call waits for its %s ends everything at once, and the next call works",
	async hold => {
		const server = openAIServer(hold);
		const live = typedLive(server);
		await live.type("/live on");
		await server.reached;
		await live.type("/live status");
		expect(live.lines.at(-1)).toMatch(/^Live call starting since \S+Z: openai, microphone on\.$/);

		// The server never answers: only the stop can end the start.
		await live.type("/live off");
		await live.connected();
		expect(live.lines.slice(1).sort()).toEqual([STOPPED, "Live call ended."].sort());
		expect(live.frames).toEqual(STOPPED_FRAMES);
		expect(server.posts).toHaveLength(hold === "key" ? 0 : 1);
		if (hold === "session") await server.requestAborted;
		expect(server.messages).toEqual([]);
		await live.type("/live status");
		expect(live.lines.at(-1)).toBe("No live call is open.");

		live.frames.length = 0;
		await live.type("/live on");
		await live.connected();
		expect(live.lines.at(-1)).toBe("Live call open: openai.");
		await live.type("/live off");
		expect(live.lines.at(-1)).toBe("Live call ended.");
		expect(live.frames.at(-1)).toEqual({ type: "live_end" });
		expect(server.messages).toEqual(["session.close"]);
	},
);

test("an RPC abort while a call connects ends it the same way", async () => {
	const server = openAIServer("session");
	const live = typedLive(server);
	await live.type("/live on");
	await server.reached;
	live.abort.abort("RPC command aborted by host");
	await live.connected();
	await server.requestAborted;
	expect(live.lines).toEqual([STOPPED]);
	expect(live.frames).toEqual(STOPPED_FRAMES);
	expect(live.bridge.status()).toEqual({ state: "off" });
});

test("a host that runs no live call says that /live is not available", async () => {
	const lines: string[] = [];
	const runtime = { output: (text: string) => void lines.push(text) } as unknown as SlashCommandRuntime;
	expect(await executeAcpBuiltinSlashCommand("/live on", runtime)).toEqual({ consumed: true, failed: true });
	expect(lines).toEqual([expect.stringContaining("Live voice is not available here")]);
});
