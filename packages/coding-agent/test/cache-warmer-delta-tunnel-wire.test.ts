import { expect, spyOn, test } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { decodeTunnelFrame, encodeTunnelFrame, TUNNEL_SUBPROTOCOL } from "@oh-my-pi/pi-ai/providers/delta-tunnel-frame";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";

const context: Context = {
	systemPrompt: ["Warm a cached prefix."],
	messages: [{ role: "user", content: "Keep the prefix.", timestamp: 1 }],
};

// Through the delta tunnel a refresh still waits for the socket and its HELLO after the send
// checks in the transport fetch. One whose entry reached its expiry floor meanwhile must not go out.
test.each([
	{ late: false, sent: 1 },
	{ late: true, sent: 0 },
])(
	"a refresh whose entry expires while it awaits the tunnel's HELLO is sent $sent times",
	async ({ late, sent }) => {
		const start = Date.now();
		let now = start;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const sends: string[] = [];
		const server = Bun.serve<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, server) {
				if (
					new URL(req.url).pathname === "/v1/tunnel" &&
					server.upgrade(req, { data: undefined, headers: { "Sec-WebSocket-Protocol": TUNNEL_SUBPROTOCOL } })
				) {
					return undefined;
				}
				return new Response("unexpected HTTP", { status: 400 });
			},
			websocket: {
				open(ws) {
					// Past the entry's 10.001 s lifetime when the HELLO arrives.
					if (late) now = start + 10_002;
					const hello = {
						v: 1,
						max_body: 16_777_216,
						max_frame: 262_144,
						idle_ms: 300_000,
						lifetime_ms: 3_600_000,
						anchors: true,
						lanes: 1,
					};
					ws.send(encodeTunnelFrame({ type: "hello", lane: 0, seq: 0, hello }));
				},
				message(ws, message) {
					if (typeof message === "string") return;
					const frame = decodeTunnelFrame(message);
					if (frame.type !== "req") return;
					sends.push("tunnel");
					const h = { "content-type": "application/json" };
					ws.send(encodeTunnelFrame({ type: "res_head", lane: 0, seq: frame.seq, status: 400, h }));
					ws.send(encodeTunnelFrame({ type: "res_end", lane: 0, seq: frame.seq, complete: true, bytes: 0 }));
				},
			},
		});
		const model = buildModel({
			id: "anthropic/claude-sonnet-4-6",
			name: "Claude",
			provider: "stencil",
			api: "anthropic-messages",
			baseUrl: "https://cloud.stencil.so",
			input: ["text"],
			reasoning: false,
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200_000,
			maxTokens: 8192,
		});
		model.promptCache = { ...model.promptCache, short: 10.001 };
		const stream = createSettingsAwareStreamFn(Settings.isolated({ "providers.deltaTunnel": true }));
		const warmer = new CacheWarmer({ stream, getMode: () => "streaming", getPromptTokens: () => 100_000 });
		const finished = Promise.withResolvers<void>();
		warmer.onRefreshEnd = () => finished.resolve();
		try {
			const fetch = async () => {
				sends.push("http");
				return new Response("{}", { status: 400 });
			};
			warmer.start(
				{ model, context, options: { apiKey: "fixture", sessionId: "tunnel-hello", fetch } },
				() => undefined,
			);
			expect(warmer.status.state).toBe("scheduled");
			// The warmer admits the catalog's host; the refresh then goes to the local tunnel server.
			model.baseUrl = server.url.origin;
			await finished.promise;
			expect(sends).toEqual(Array(sent).fill("tunnel"));
		} finally {
			warmer.cancel();
			server.stop(true);
			clock.mockRestore();
		}
	},
	10_000,
);
