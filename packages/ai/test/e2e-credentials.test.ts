/**
 * The credentials the live-provider legs take (oauth.ts), checked offline: which setting `e2eApiKey`
 * reads under which `E2E` value, and that a key it gave out reaches the provider's request but no
 * provider error a test could print, through each client the providers read a response with:
 * `fetch`, `node:https` (cowork-fetch, the Anthropic transport) and WebSocket (Bun's and `ws`).
 */
import { describe, expect, it } from "bun:test";
import * as https from "node:https";
import * as zlib from "node:zlib";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { stream } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withEnv } from "./helpers";
import { selfSignedCertificate } from "./helpers/self-signed-cert";
import { e2eApiKey } from "./oauth";

describe("e2eApiKey", () => {
	it("reads OMP_TEST_<NAME> first, then <NAME> itself, and sets <NAME> to the key", async () => {
		await withEnv(
			{ E2E: "1", OMP_TEST_GEMINI_API_KEY: "gemini-setting-key", GEMINI_API_KEY: "gemini-bare-key" },
			() => {
				expect(e2eApiKey("GEMINI_API_KEY")).toBe("gemini-setting-key");
				expect(Bun.env.GEMINI_API_KEY).toBe("gemini-setting-key");
			},
		);
		// The test preload keeps ANTHROPIC_API_KEY, and a runner can hand a model token over by that name.
		await withEnv(
			{ E2E: "1", OMP_TEST_ANTHROPIC_API_KEY: undefined, ANTHROPIC_API_KEY: "anthropic-bare-key" },
			() => {
				expect(e2eApiKey("ANTHROPIC_API_KEY")).toBe("anthropic-bare-key");
			},
		);
		await withEnv({ E2E: "1", OMP_TEST_MISTRAL_API_KEY: undefined, MISTRAL_API_KEY: undefined }, () => {
			expect(e2eApiKey("MISTRAL_API_KEY")).toBeUndefined();
		});
	});

	it("gives out a key only when E2E is a true value: E2E=0 gives none", async () => {
		const keys = { OMP_TEST_ANTHROPIC_API_KEY: "anthropic-setting-key", ANTHROPIC_API_KEY: undefined };
		for (const value of [undefined, "", "0", "false", "no", "off"]) {
			await withEnv({ ...keys, E2E: value }, () => {
				expect({ value, key: e2eApiKey("ANTHROPIC_API_KEY") }).toEqual({ value, key: undefined });
			});
		}
		for (const value of ["1", "true", "yes", "on"]) {
			await withEnv({ ...keys, E2E: value }, () => {
				expect({ value, key: e2eApiKey("ANTHROPIC_API_KEY") }).toEqual({ value, key: "anthropic-setting-key" });
			});
		}
	});
});

describe("a key e2eApiKey gave out", () => {
	it("reaches the provider's request, and not the error text of an upstream that repeats it", async () => {
		const key = `sk-mask-${crypto.randomUUID()}`;
		const sent: string[] = [];
		let repeat = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const authorization = request.headers.get("authorization") ?? "";
				sent.push(authorization);
				const message = repeat ? `invalid key ${authorization.slice("Bearer ".length)}` : "invalid key";
				return Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
			},
		});
		try {
			await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key, OPENAI_API_KEY: undefined }, async () => {
				expect(e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
				const model = buildModel({
					id: "gpt-5-mini",
					name: "gpt-5-mini",
					api: "openai-responses",
					provider: "openai",
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					input: ["text"],
					reasoning: true,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 4096,
					maxTokens: 512,
				});
				const ask = () =>
					stream(
						model,
						{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
						{ reasoning: "low", maxTokens: 128 },
					).result();
				// Control: an error that does not repeat the key reaches the test as the upstream wrote it.
				const plain = await ask();
				repeat = true;
				const repeated = await ask();
				expect(sent.map(authorization => authorization === `Bearer ${key}`)).toEqual([true, true]);
				expect(plain.stopReason).toBe("error");
				expect(plain.errorMessage ?? "").toContain("invalid key");
				expect(repeated.stopReason).toBe("error");
				expect((repeated.errorMessage ?? "").includes(key)).toBe(false);
				expect(repeated.errorMessage ?? "").toContain("invalid key [OPENAI_API_KEY]");
			});
		} finally {
			server.stop(true);
		}
	});

	it("reaches cowork-fetch's node:https request, and not the error body an upstream repeats it in, plain or gzip", async () => {
		const key = `sk-ant-mask-${crypto.randomUUID()}`;
		const { cert, key: serverKey } = selfSignedCertificate();
		const sent: string[] = [];
		const server = https.createServer({ cert, key: serverKey }, (request, response) => {
			const given = String(request.headers["x-api-key"]);
			sent.push(given);
			const message = request.url?.startsWith("/quiet/") ? "invalid x-api-key" : `invalid x-api-key ${given}`;
			const body = JSON.stringify({ type: "error", error: { type: "authentication_error", message } });
			if (request.url?.startsWith("/gzip/")) {
				response.writeHead(401, { "content-type": "application/json", "content-encoding": "gzip" });
				response.end(zlib.gzipSync(body));
				return;
			}
			response.writeHead(401, { "content-type": "application/json" });
			response.end(body);
		});
		const listening = Promise.withResolvers<void>();
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const address = server.address();
		const port = typeof address === "object" && address !== null ? address.port : 0;
		try {
			await withEnv({ E2E: "1", OMP_TEST_ANTHROPIC_API_KEY: key, ANTHROPIC_API_KEY: undefined }, async () => {
				expect(e2eApiKey("ANTHROPIC_API_KEY") === key).toBe(true);
				const shown: Record<string, unknown>[] = [];
				for (const path of ["/quiet/v1/messages", "/v1/messages", "/gzip/v1/messages"]) {
					// The certificate's own name: Bun refuses an IP address as a TLS server name.
					const init: RequestInit & { tls: { ca: string; serverName: string } } = {
						method: "POST",
						headers: { "content-type": "application/json", "x-api-key": key },
						body: "{}",
						tls: { ca: cert, serverName: "localhost" },
					};
					const response = await coworkFetch(`https://127.0.0.1:${port}${path}`, init);
					const text = await response.text();
					shown.push({ path, status: response.status, key: text.includes(key), text: text.replace(key, "<key>") });
				}
				expect(sent.map(given => given === key)).toEqual([true, true, true]);
				const answer = (message: string) =>
					JSON.stringify({ type: "error", error: { type: "authentication_error", message } });
				expect(shown).toEqual([
					// Control: an error that does not repeat the key reaches the reader as the upstream wrote it.
					{ path: "/quiet/v1/messages", status: 401, key: false, text: answer("invalid x-api-key") },
					{ path: "/v1/messages", status: 401, key: false, text: answer("invalid x-api-key [ANTHROPIC_API_KEY]") },
					{
						path: "/gzip/v1/messages",
						status: 401,
						key: false,
						text: answer("invalid x-api-key [ANTHROPIC_API_KEY]"),
					},
				]);
			});
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});

	it("reaches a WebSocket upgrade, and not a frame that repeats it, through Bun's WebSocket and the ws module", async () => {
		const key = `sk-ws-mask-${crypto.randomUUID()}`;
		const given: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, bun) {
				given.push(request.headers.get("authorization") ?? "");
				return bun.upgrade(request) ? undefined : new Response("upgrade required", { status: 426 });
			},
			websocket: {
				open(socket) {
					const frame = `{"type":"error","message":"invalid token ${given.at(-1)}"}`;
					socket.send(frame);
					socket.send(Buffer.from(frame));
				},
				message() {},
			},
		});
		// Both clients the Codex transport opens (responses-websocket-connection.ts), with request headers.
		type SocketClass = new (url: string, options: Bun.WebSocketOptions) => Bun.WebSocket;
		const clients: [string, SocketClass][] = [
			["WebSocket", WebSocket as unknown as SocketClass],
			["ws", require("ws") as SocketClass],
		];
		try {
			await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key, OPENAI_API_KEY: undefined }, async () => {
				expect(e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
				const frames: Record<string, string[]> = {};
				for (const [name, Socket] of clients) {
					const received: string[] = [];
					const both = Promise.withResolvers<void>();
					const socket = new Socket(`ws://127.0.0.1:${server.port}/`, {
						headers: { authorization: `Bearer ${key}` },
					});
					socket.binaryType = "nodebuffer";
					socket.onmessage = event => {
						received.push(String(event.data));
						if (received.length === 2) both.resolve();
					};
					await both.promise;
					socket.close();
					frames[name] = received;
				}
				expect(given).toEqual([`Bearer ${key}`, `Bearer ${key}`]);
				const masked = '{"type":"error","message":"invalid token Bearer [OPENAI_API_KEY]"}';
				expect(frames).toEqual({ WebSocket: [masked, masked], ws: [masked, masked] });
			});
		} finally {
			server.stop(true);
		}
	});
});
