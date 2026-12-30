/**
 * A secret the live-provider legs give out (oauth.ts) reaches no byte a provider reads back, by any field: the body
 * whatever its content-encoding, the reason phrase, a header's value or name, an error event inside a successful
 * stream, the text a client assembles from a stream's deltas and the partial message of each event, the Cowork
 * rejection log. Settings that are not secrets reach the test as they came. Each row holds its control: the same
 * upstream without the echo.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as http from "node:http";
import * as https from "node:https";
import { gzipSync } from "node:zlib";
import { buildAnthropicHeaders } from "@oh-my-pi/pi-ai/providers/anthropic-headers";
import { getClaudeCodeUserAgent } from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { CodexApiError } from "@oh-my-pi/pi-ai/providers/openai-codex/response-handler";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { stream, toProviderContext } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import { endpoint, send, sse, textEvents } from "./fixtures/openai-responses-server";
import { withEnv } from "./helpers";
import { maskKey } from "./helpers/key-mask";
import { selfSignedCertificate } from "./helpers/self-signed-cert";
// A namespace, so a helper without e2eSetting fails only the rows that call it.
import * as oauth from "./oauth";

type Handler = (request: http.IncomingMessage, response: http.ServerResponse) => void;

async function listen(server: http.Server): Promise<number> {
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no TCP address");
	return address.port;
}

async function withTls(handler: Handler, run: (port: number, cert: string) => Promise<void>): Promise<void> {
	const { cert, key } = selfSignedCertificate();
	const server = https.createServer({ cert, key }, handler);
	try {
		await run(await listen(server), cert);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

async function withPlain(handler: Handler, run: (port: number) => Promise<void>): Promise<void> {
	const server = http.createServer(handler);
	try {
		await run(await listen(server));
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

function cowork(port: number, cert: string, path: string, key: string): Promise<Response> {
	const init: RequestInit & { tls: { ca: string; serverName: string } } = {
		method: "POST",
		headers: { "content-type": "application/json", "x-api-key": key },
		body: "{}",
		// The certificate's own name: Bun refuses an IP address as a TLS server name.
		tls: { ca: cert, serverName: "localhost" },
	};
	return coworkFetch(`https://127.0.0.1:${port}${path}`, init);
}

const anthropicKey = () => `sk-ant-mask-${crypto.randomUUID()}`;
const openaiKey = () => `sk-openai-mask-${crypto.randomUUID()}`;

/** Debug lines cowork-fetch logs for a rejected request, as JSON, while `run` runs. */
async function coworkRejections(run: () => Promise<void>): Promise<string[]> {
	const logged: string[] = [];
	const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
		if (message === "cowork transport rejected") logged.push(JSON.stringify(details));
	});
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
	return logged;
}

describe("a secret e2eApiKey gave out", () => {
	it("stays out of a 401 request-id header cowork-fetch reads, and out of its rejection log", async () => {
		const key = anthropicKey();
		const sent: boolean[] = [];
		const requestIds: string[] = [];
		const logged = await coworkRejections(() =>
			withEnv({ E2E: "1", OMP_TEST_ANTHROPIC_API_KEY: key, ANTHROPIC_API_KEY: undefined }, async () => {
				expect(oauth.e2eApiKey("ANTHROPIC_API_KEY") === key).toBe(true);
				await withTls(
					(request, response) => {
						const given = String(request.headers["x-api-key"]);
						sent.push(given === key);
						response.writeHead(401, { "request-id": request.url === "/control" ? "req_ordinary" : given });
						response.end(`rejected ${given}`);
					},
					async (port, cert) => {
						for (const path of ["/control", "/echo"]) {
							const response = await cowork(port, cert, path, key);
							expect(await response.text()).toBe("rejected [ANTHROPIC_API_KEY]");
							requestIds.push((response.headers.get("request-id") ?? "").replaceAll(key, "<key>"));
						}
					},
				);
			}),
		);
		expect({
			sent,
			requestIds,
			lines: logged.length,
			controlLogged: logged[0]?.includes("req_ordinary") ?? false,
			keyInLog: logged.some(line => line.includes(key)),
		}).toEqual({
			sent: [true, true],
			requestIds: ["req_ordinary", "[ANTHROPIC_API_KEY]"],
			lines: 2,
			controlLogged: true,
			keyInLog: false,
		});
	});

	it("stays out of the OpenAI error a test prints when an HTTP 200 stream sends an error event that repeats it", async () => {
		const key = openaiKey();
		let echo = false;
		const sent: boolean[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const authorization = request.headers.get("authorization") ?? "";
				sent.push(authorization === `Bearer ${key}`);
				const message = echo ? `provider stream refused ${authorization}` : "ordinary provider stream error";
				const event = { type: "error", code: "server_error", message, param: null, sequence_number: 1 };
				return new Response(`event: error\ndata: ${JSON.stringify(event)}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			},
		});
		try {
			await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key, OPENAI_API_KEY: undefined }, async () => {
				expect(oauth.e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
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
				const control = await ask();
				echo = true;
				const echoed = await ask();
				expect(sent.length).toBeGreaterThan(1);
				expect(sent.every(Boolean)).toBe(true);
				expect(control.stopReason).toBe("error");
				expect(control.errorMessage ?? "").toContain("ordinary provider stream error");
				expect(echoed.stopReason).toBe("error");
				expect(echoed.errorMessage ?? "").toContain("provider stream refused Bearer [OPENAI_API_KEY]");
				expect({ keyInError: (echoed.errorMessage ?? "").includes(key) }).toEqual({ keyInError: false });
			});
		} finally {
			server.stop(true);
		}
	});

	it("stays out of a 401 body cowork-fetch reads as plain bytes, whatever content-encoding it names", async () => {
		const key = anthropicKey();
		await withEnv({ E2E: "1", OMP_TEST_ANTHROPIC_API_KEY: key, ANTHROPIC_API_KEY: undefined }, async () => {
			expect(oauth.e2eApiKey("ANTHROPIC_API_KEY") === key).toBe(true);
			await withTls(
				(request, response) => {
					const given = String(request.headers["x-api-key"]);
					const headers: Record<string, string> = { "content-type": "text/plain" };
					if (request.url === "/utf8") headers["content-encoding"] = "utf-8";
					if (request.url === "/none") headers["content-encoding"] = "none";
					response.writeHead(401, headers);
					response.end(`invalid x-api-key ${given}`);
				},
				async (port, cert) => {
					const seen: Record<string, string> = {};
					for (const path of ["/plain", "/utf8", "/none"]) {
						const response = await cowork(port, cert, path, key);
						seen[path] = (await response.text()).replaceAll(key, "<key>");
					}
					expect(seen).toEqual({
						"/plain": "invalid x-api-key [ANTHROPIC_API_KEY]",
						"/utf8": "invalid x-api-key [ANTHROPIC_API_KEY]",
						"/none": "invalid x-api-key [ANTHROPIC_API_KEY]",
					});
				},
			);
		});
	});

	it("stays out of a 401 reason phrase on the node:https path (cowork-fetch's statusText)", async () => {
		const key = anthropicKey();
		await withEnv({ E2E: "1", OMP_TEST_ANTHROPIC_API_KEY: key, ANTHROPIC_API_KEY: undefined }, async () => {
			expect(oauth.e2eApiKey("ANTHROPIC_API_KEY") === key).toBe(true);
			await withTls(
				(request, response) => {
					const given = String(request.headers["x-api-key"]);
					const reason = request.url === "/control" ? "Unauthorized ordinary" : `invalid x-api-key ${given}`;
					response.writeHead(401, reason, { "content-type": "text/plain" });
					response.end("denied");
				},
				async (port, cert) => {
					const seen: Record<string, string> = {};
					for (const path of ["/control", "/echo"]) {
						const response = await cowork(port, cert, path, key);
						await response.text();
						seen[path] = response.statusText.replaceAll(key, "<key>");
					}
					expect(seen).toEqual({
						"/control": "Unauthorized ordinary",
						"/echo": "invalid x-api-key [ANTHROPIC_API_KEY]",
					});
				},
			);
		});
	});

	it("stays out of the Codex error a bodiless 401 builds from its reason phrase, and out of its headers (fetch path)", async () => {
		const key = openaiKey();
		await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key, OPENAI_API_KEY: undefined }, async () => {
			expect(oauth.e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
			await withPlain(
				(request, response) => {
					const given = String(request.headers.authorization);
					const control = request.url === "/control";
					response.writeHead(401, control ? "Unauthorized ordinary" : `invalid token ${given}`, {
						"content-length": "0",
						"x-request-id": control ? "req_ordinary" : given,
					});
					response.end();
				},
				async port => {
					const seen: Record<string, unknown> = {};
					for (const path of ["/control", "/echo"]) {
						const response = await fetch(`http://127.0.0.1:${port}${path}`, {
							headers: { authorization: `Bearer ${key}` },
						});
						const requestId = response.headers.get("x-request-id") ?? "";
						const error = await CodexApiError.fromResponse(response);
						seen[path] = {
							status: response.status,
							message: error.message.replaceAll(key, "<key>"),
							requestId: requestId.replaceAll(key, "<key>"),
						};
					}
					expect(seen).toEqual({
						"/control": { status: 401, message: "Unauthorized ordinary", requestId: "req_ordinary" },
						"/echo": {
							status: 401,
							message: "invalid token Bearer [OPENAI_API_KEY]",
							requestId: "Bearer [OPENAI_API_KEY]",
						},
					});
				},
			);
		});
	});

	it("is masked in a 200 stream as it arrives, a secret cut across two chunks included", async () => {
		const key = anthropicKey();
		await withEnv({ E2E: "1", OMP_TEST_ANTHROPIC_API_KEY: key, ANTHROPIC_API_KEY: undefined }, async () => {
			expect(oauth.e2eApiKey("ANTHROPIC_API_KEY") === key).toBe(true);
			let sending: http.ServerResponse | undefined;
			await withTls(
				(_request, response) => {
					sending = response;
					response.writeHead(200, { "content-type": "text/plain", "x-mask": "original" });
					response.write(`first ${key} `);
				},
				async (port, cert) => {
					const response = await cowork(port, cert, "/stream", key);
					const reader = response.body!.getReader();
					// The server holds the stream open: the first chunk arrives before it ends.
					const first = await reader.read();
					expect(response.status).toBe(200);
					expect(response.headers.get("x-mask")).toBe("original");
					expect(Buffer.from(first.value!).toString()).toBe("first [ANTHROPIC_API_KEY] ");
					const cut = 12;
					sending!.write(`then ${key.slice(0, cut)}`);
					// A real pause between the two writes: only it makes them reach the client as two chunks.
					await Bun.sleep(50);
					sending!.end(`${key.slice(cut)} end`);
					let rest = "";
					for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
						rest += Buffer.from(chunk.value).toString();
					}
					expect(rest).toBe("then [ANTHROPIC_API_KEY] end");
				},
			);
		});
	});
	it("stays out of the headers of a WebSocket upgrade the server refuses (the ws module the Codex transport inspects)", async () => {
		const key = openaiKey();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const given = request.headers.get("authorization") ?? "";
				const control = new URL(request.url).pathname === "/control";
				return new Response("denied", {
					status: 401,
					headers: { "x-request-id": control ? "req_ordinary" : given },
				});
			},
		});
		type Handshake = { headers: Record<string, unknown>; destroy(): void };
		type InspectedSocket = {
			once(event: "unexpected-response", listener: (request: unknown, response: Handshake) => void): void;
			once(event: "error", listener: (error: unknown) => void): void;
		};
		const WsSocket = require("ws") as new (
			url: string,
			options: { headers: Record<string, string> },
		) => InspectedSocket;
		try {
			await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key, OPENAI_API_KEY: undefined }, async () => {
				expect(oauth.e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
				const seen: Record<string, string> = {};
				for (const path of ["/control", "/echo"]) {
					const socket = new WsSocket(`ws://127.0.0.1:${server.port}${path}`, {
						headers: { authorization: `Bearer ${key}` },
					});
					const response = await new Promise<Handshake>((resolve, reject) => {
						socket.once("unexpected-response", (_request, handshake) => resolve(handshake));
						socket.once("error", reject);
					});
					seen[path] = String(response.headers["x-request-id"]).replaceAll(key, "<key>");
					response.destroy();
				}
				expect(seen).toEqual({ "/control": "req_ordinary", "/echo": "Bearer [OPENAI_API_KEY]" });
			});
		} finally {
			server.stop(true);
		}
	});

	it("a secret cut across HTTP writes of any length reaches the reader masked, after the text before it", async () => {
		const key = `long-${crypto.randomUUID().repeat(52)}-end`;
		await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key }, async () => {
			expect(oauth.e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
			let sending: http.ServerResponse | undefined;
			await withPlain(
				(_request, response) => {
					sending = response;
					response.writeHead(200);
					response.write(`ordinary ${key.slice(0, 80)}`);
				},
				async port => {
					const response = await fetch(`http://127.0.0.1:${port}`);
					const reader = response.body!.getReader();
					const first = await reader.read();
					const prefix = Buffer.from(first.value!).toString();
					sending!.write(key.slice(80, 1300));
					await Bun.sleep(80);
					sending!.end(`${key.slice(1300)} done`);
					let rest = "";
					for (let read = await reader.read(); !read.done; read = await reader.read()) {
						rest += Buffer.from(read.value).toString();
					}
					expect({
						prefixUntouched: prefix === "ordinary ",
						restMasked: rest === "[OPENAI_API_KEY] done",
						leaked: (prefix + rest).includes(key),
					}).toEqual({ prefixUntouched: true, restMasked: true, leaked: false });
				},
			);
		});
	});

	it("stays out of a response header's name, and an ordinary custom header arrives as it came", async () => {
		const key = openaiKey();
		await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key }, async () => {
			expect(oauth.e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
			await withPlain(
				(request, response) => {
					const given = String(request.headers["x-api-key"]);
					response.writeHead(401, { "x-ordinary-header": "ordinary", [`echo-${given}`]: "refused" });
					response.end("denied");
				},
				async port => {
					const response = await fetch(`http://127.0.0.1:${port}`, { headers: { "x-api-key": key } });
					const fetchNames = Array.from(response.headers.keys());
					await response.text();
					const node = Promise.withResolvers<http.IncomingMessage>();
					http
						.request({ hostname: "127.0.0.1", port, headers: { "x-api-key": key } }, node.resolve)
						.once("error", node.reject)
						.end();
					const message = await node.promise;
					message.resume();
					const nodeNames = [
						...Object.keys(message.headers),
						...message.rawHeaders.filter((_, at) => at % 2 === 0),
					];
					expect({
						ordinary: response.headers.get("x-ordinary-header"),
						nodeOrdinary: message.headers["x-ordinary-header"],
						masked: fetchNames.includes("echo--openai_api_key-"),
						secretInName: [...fetchNames, ...nodeNames].some(name =>
							name.toLowerCase().includes(key.toLowerCase()),
						),
					}).toEqual({ ordinary: "ordinary", nodeOrdinary: "ordinary", masked: true, secretInName: false });
				},
			);
		});
	});

	it("reaches a WebSocket reader masked when the frame that carries it is cut into continuation frames", async () => {
		const key = openaiKey();
		await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key }, async () => {
			expect(oauth.e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
			type PeerSocket = { send(data: string, options?: { fin?: boolean }): void; terminate(): void };
			const { WebSocketServer } = require("ws") as {
				WebSocketServer: new (options: { server: http.Server }) => {
					clients: Set<PeerSocket>;
					on(event: "connection", listener: (socket: PeerSocket) => void): void;
					close(): void;
				};
			};
			const server = http.createServer();
			const peer = new WebSocketServer({ server });
			peer.on("connection", socket => {
				socket.send("ordinary");
				socket.send(key.slice(0, 13), { fin: false });
				socket.send(key.slice(13), { fin: true });
			});
			try {
				const socket = new WebSocket(`ws://127.0.0.1:${await listen(server)}`);
				const received: string[] = [];
				const gotBoth = Promise.withResolvers<void>();
				socket.onmessage = event => {
					received.push(String(event.data));
					if (received.length === 2) gotBoth.resolve();
				};
				socket.onerror = () => gotBoth.reject(new Error("loopback WebSocket failed"));
				try {
					await gotBoth.promise;
					expect(received.map(value => value.replaceAll(key, "<key>"))).toEqual(["ordinary", "[OPENAI_API_KEY]"]);
				} finally {
					socket.close();
				}
			} finally {
				for (const client of peer.clients) client.terminate();
				peer.close();
				server.close();
			}
		});
	});

	for (const websocket of [false, true]) {
		it(`stays out of the text a client assembles from OpenAI ${websocket ? "WebSocket" : "SSE"} deltas`, async () => {
			const key = openaiKey();
			// Reply 1 is the control: ordinary text. Reply 2 carries the key in one delta, reply 3 cut across two.
			const events = (index: number) => {
				const frames = textEvents(index === 1 ? "ordinary text" : key, `r${index}`);
				if (index === 3) {
					const at = frames.findIndex(frame => frame.type === "response.output_text.delta");
					const one = frames[at]!;
					frames.splice(at, 1, { ...one, delta: key.slice(0, 13) }, { ...one, delta: key.slice(13) });
				}
				return frames;
			};
			const wire = endpoint((socket, _body, index) => send(socket, events(index)), {
				httpResponse: (_body, index) => sse(events(index)),
			});
			const state = new Map<string, ProviderSessionState>();
			try {
				await withEnv({ E2E: "1", OMP_TEST_OPENAI_API_KEY: key }, async () => {
					expect(oauth.e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
					const model = {
						...getBundledModel("openai", "gpt-5-mini"),
						baseUrl: `http://127.0.0.1:${wire.server.port}/v1`,
					};
					const outcomes = [];
					for (let reply = 1; reply <= 3; reply++) {
						const response = streamOpenAIResponses(
							model,
							toProviderContext({ messages: [{ role: "user", content: "test", timestamp: 1 }] }, model),
							{
								apiKey: key,
								preferWebsockets: websocket,
								sessionId: "mask",
								providerSessionState: state,
								streamFirstEventTimeoutMs: 1000,
								streamIdleTimeoutMs: 1000,
							},
						);
						let visible = "";
						let ended = "";
						for await (const event of response) {
							if (event.type === "text_delta") visible += event.delta;
							if (event.type === "text_end") ended += event.content;
						}
						const final = await response.result();
						const finalText = final.content.map(part => (part.type === "text" ? part.text : "")).join("");
						outcomes.push({
							stop: final.stopReason,
							ordinary: visible.includes("ordinary text"),
							redacted: visible.includes("[OPENAI_API_KEY]"),
							leaked: [visible, ended, finalText].some(text => text.includes(key)),
						});
					}
					expect({
						websocketRequests: wire.requests.length,
						httpRequests: wire.httpRequests.length,
						outcomes,
					}).toEqual({
						websocketRequests: websocket ? 3 : 0,
						httpRequests: websocket ? 0 : 3,
						outcomes: [
							{ stop: "stop", ordinary: true, redacted: false, leaked: false },
							{ stop: "stop", ordinary: false, redacted: true, leaked: false },
							{ stop: "stop", ordinary: false, redacted: true, leaked: false },
						],
					});
				});
			} finally {
				for (const value of state.values()) value.close();
				await wire.server.stop(true);
			}
		});
	}

	it("leaves a successful HEAD with compressed representation headers a successful empty response", async () => {
		const representation = gzipSync("ordinary payload");
		await withPlain(
			(request, response) => {
				response.writeHead(200, { "content-encoding": "gzip", "content-length": representation.length });
				if (request.method === "HEAD") response.end();
				else response.end(representation);
			},
			async port => {
				const read = (method: string) => {
					const { promise, resolve, reject } = Promise.withResolvers<{
						status?: number;
						encoding?: string;
						text: string;
						error?: string;
					}>();
					const request = http.request({ hostname: "127.0.0.1", port, method }, response => {
						let text = "";
						const status = response.statusCode;
						const encoding = String(response.headers["content-encoding"] ?? "");
						response.on("data", chunk => {
							text += String(chunk);
						});
						response.on("end", () => resolve({ status, encoding, text }));
						response.on("error", error => resolve({ status, encoding, text, error: error.message }));
					});
					request.once("error", reject).end();
					return promise;
				};
				const key = anthropicKey();
				await withEnv({ E2E: "1", OMP_TEST_ANTHROPIC_API_KEY: key }, async () => {
					expect(oauth.e2eApiKey("ANTHROPIC_API_KEY") === key).toBe(true);
					const get = await read("GET");
					const head = await read("HEAD");
					const fetched = await fetch(`http://127.0.0.1:${port}`, { method: "HEAD" });
					// The reader saw the HEAD fail on one Bun release and pass on another: the log names the one this ran on.
					console.log(`HEAD row: Bun ${Bun.version}`);
					expect({
						get,
						head,
						fetchHead: { status: fetched.status, length: fetched.headers.get("content-length") },
					}).toEqual({
						get: { status: 200, encoding: "", text: "ordinary payload" },
						head: { status: 200, encoding: "gzip", text: "" },
						fetchHead: { status: 200, length: String(representation.length) },
					});
				});
			},
		);
	});
});

describe("cowork-fetch's rejection log", () => {
	it("names an ordinary request-id, and never a credential the request sent, a key no test registered included", async () => {
		const key = `sk-ant-unregistered-${crypto.randomUUID()}`;
		const logged = await coworkRejections(() =>
			withTls(
				(request, response) => {
					const given = String(request.headers["x-api-key"]);
					response.writeHead(401, { "request-id": request.url === "/control" ? "req_ordinary" : `echo ${given}` });
					response.end("denied");
				},
				async (port, cert) => {
					for (const path of ["/control", "/echo"]) await (await cowork(port, cert, path, key)).text();
				},
			),
		);
		expect({
			lines: logged.length,
			controlLogged: logged[0]?.includes("req_ordinary") ?? false,
			echoLogged: logged[1]?.includes("echo [redacted]") ?? false,
			keyInLog: logged.some(line => line.includes(key)),
		}).toEqual({ lines: 2, controlLogged: true, echoLogged: true, keyInLog: false });
	});

	it("names an ordinary request-id, and never a session cookie or a caller's gateway key the request sent", async () => {
		const cookie = `cookie-${crypto.randomUUID()}`;
		const gatewayKey = `gateway-${crypto.randomUUID()}`;
		const apiKey = `api-${crypto.randomUUID()}`;
		let requests = 0;
		const logged = await coworkRejections(() =>
			withTls(
				(request, response) => {
					const header = String(request.headers.cookie);
					const token = header
						.split("; ")
						.find(value => value.startsWith("session="))
						?.slice("session=".length);
					const sent = token === cookie && request.headers["x-gateway-key"] === gatewayKey;
					if (sent && request.headers["x-api-key"] === apiKey) requests++;
					const ids = {
						"/ordinary": "ordinary_request",
						"/api": apiKey,
						"/cookie": token,
						"/gateway": request.headers["x-gateway-key"],
					};
					response.writeHead(401, { "request-id": String(ids[request.url as keyof typeof ids]) });
					response.end("denied");
				},
				async (port, cert) => {
					for (const path of ["/ordinary", "/api", "/cookie", "/gateway"]) {
						const init = {
							method: "POST",
							headers: {
								cookie: `theme=light; session=${cookie}; locale=en`,
								"x-gateway-key": gatewayKey,
								"x-api-key": apiKey,
							},
							tls: { ca: cert, serverName: "localhost" },
						};
						const response = await coworkFetch(`https://127.0.0.1:${port}${path}`, init);
						expect(response.status).toBe(401);
						await response.text();
					}
				},
			),
		);
		expect({
			requests,
			logs: logged.length,
			ordinary: logged[0]?.includes("ordinary_request"),
			knownKeyHidden: !logged[1]?.includes(apiKey),
			cookieHidden: !logged[2]?.includes(cookie),
			gatewayHidden: !logged[3]?.includes(gatewayKey),
			redacted: logged.slice(1).every(line => line.includes("[redacted]")),
		}).toEqual({
			requests: 4,
			logs: 4,
			ordinary: true,
			knownKeyHidden: true,
			cookieHidden: true,
			gatewayHidden: true,
			redacted: true,
		});
	});

	/** The values the Cowork rows send: a bearer token, a quoted session cookie, a key under a header of any name, a PIN. */
	const sent = {
		token: "synthetic-token-for-the-log",
		cookie: "synthetic-cookie-for-the-log",
		clave: "synthetic-clave-for-the-log",
		pin: "5927184",
	};

	/**
	 * The request-id and server each rejection logs, for six requests that each send every value of `sent` and two of
	 * the product's own metadata headers, as their request-id names: an ordinary id that holds the metadata values,
	 * then the token, the PIN, the cookie's value without its quotes, the key, and an opaque id with the PIN inside it.
	 * Every response names its server `envoy`.
	 */
	async function loggedRejections() {
		const ids = ["req_0_cli_control", sent.token, sent.pin, sent.cookie, sent.clave, `id${sent.pin}tail`];
		const received: boolean[] = [];
		const logged: { id: unknown; server: unknown }[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message !== "cowork transport rejected") return;
			const headers = (details as { headers?: Record<string, unknown> } | undefined)?.headers ?? {};
			logged.push({ id: headers["request-id"], server: headers.server });
		});
		try {
			await withTls(
				(request, response) => {
					received.push(
						request.headers.authorization === `Bearer ${sent.token}` &&
							request.headers.cookie === `locale=en; session="${sent.cookie}"` &&
							request.headers["x-api-clave"] === sent.clave &&
							request.headers["x-session-pin"] === sent.pin,
					);
					response.writeHead(401, { "request-id": ids[Number(request.url?.slice(1))], server: "envoy" });
					response.end("denied");
				},
				async (port, cert) => {
					for (const index of ids.keys()) {
						const response = await coworkFetch(`https://127.0.0.1:${port}/${index}`, {
							method: "POST",
							headers: {
								authorization: `Bearer ${sent.token}`,
								cookie: `locale=en; session="${sent.cookie}"`,
								"x-api-clave": sent.clave,
								"x-session-pin": sent.pin,
								"x-stainless-retry-count": "0",
								"x-app": "cli",
							},
							tls: { ca: cert, serverName: "localhost" },
						});
						expect(response.status).toBe(401);
						await response.text();
					}
				},
			);
		} finally {
			spy.mockRestore();
		}
		// Control: every request reached the server with every value, and each rejection was logged once.
		expect({ received: received.length === ids.length && received.every(Boolean), logs: logged.length }).toEqual({
			received: true,
			logs: ids.length,
		});
		return logged;
	}

	it("keeps an ordinary request-id and server name, and redacts a sent token or PIN the server repeats alone", async () => {
		const logged = await loggedRejections();
		expect({ ids: logged.slice(0, 3).map(line => line.id), servers: logged.map(line => line.server) }).toEqual({
			ids: ["req_0_cli_control", "[redacted]", "[redacted]"],
			servers: Array(6).fill("envoy"),
		});
	});

	for (const [kind, index, shown] of [
		["the value of a quoted cookie, repeated without its quotes", 3, "[redacted]"],
		["a key sent under a header whose name says nothing of a key (X-Api-Clave)", 4, "[redacted]"],
		["a seven-digit PIN inside a longer request-id", 5, "id[redacted]tail"],
	] as const) {
		it(`redacts ${kind}`, async () => {
			const logged = await loggedRejections();
			expect(logged[index]?.id === shown).toBe(true);
		});
	}

	/**
	 * Send `headers` to `target` (a path, a query included) on a server that rejects the request with the request-id
	 * `id(value)`, where `value` is what it received in the header `name`, and its server named `envoy`; give back what
	 * it received, the target it was asked for, and the url (its host shown as `<host>`), request-id and server of the
	 * one rejection logged.
	 */
	async function rejectedAt(
		headers: Record<string, string>,
		name: string,
		target: string,
		id: (value: string) => string,
	) {
		let received: string | undefined;
		let asked: string | undefined;
		const logged: { url: unknown; id: unknown; server: unknown }[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message !== "cowork transport rejected") return;
			const line = (details ?? {}) as { url?: unknown; headers?: Record<string, unknown> };
			const shown = line.headers ?? {};
			logged.push({ url: line.url, id: shown["request-id"], server: shown.server });
		});
		try {
			await withTls(
				(request, response) => {
					received = String(request.headers[name]);
					asked = request.url;
					response.writeHead(401, { "request-id": id(received), server: "envoy" });
					response.end("denied");
				},
				async (port, cert) => {
					const response = await coworkFetch(`https://127.0.0.1:${port}${target}`, {
						method: "POST",
						headers,
						tls: { ca: cert, serverName: "localhost" },
					});
					expect(response.status).toBe(401);
					await response.text();
				},
			);
		} finally {
			spy.mockRestore();
		}
		expect(logged.length).toBe(1);
		const [line] = logged;
		const url = String(line?.url).replace(/^127\.0\.0\.1:\d+/, "<host>");
		return { received, asked, url, id: line?.id, server: line?.server };
	}

	/** `rejectedAt` the path `/`: what the server received, and the request-id and server logged. */
	async function echoedRejection(headers: Record<string, string>, name: string, id: (value: string) => string) {
		const seen = await rejectedAt(headers, name, "/", id);
		return { received: seen.received, id: seen.id, server: seen.server };
	}

	const credential = "fixture-cowork-private-7812";
	for (const [name, value] of [
		["x-gateway-token", credential],
		["x-stainless-session-token", credential],
		["user-agent", `claude-cli/0.0.0 ${credential}`],
		["x-stainless-helper", credential],
	] as const) {
		it(`redacts a credential a caller sends as ${name} through the Anthropic OAuth headers`, async () => {
			const headers = buildAnthropicHeaders({
				apiKey: "fixture-not-a-live-key",
				isOAuth: true,
				baseUrl: "https://api.anthropic.com",
				modelHeaders: { [name]: value },
			});
			const seen = await echoedRejection(headers, name, sent => `request_${sent}`);
			expect(seen).toEqual({ received: value, id: "request_[redacted]", server: "envoy" });
		});
	}

	it("redacts each part of a caller's User-Agent the server repeats, on the API-key branch too, and a caller's x-stainless- token", async () => {
		const token = `fixture-ua-${crypto.randomUUID()}`;
		const stainless = `fixture-stainless-${crypto.randomUUID()}`;
		const gateway = `fixture-gateway-${crypto.randomUUID()}`;
		const headers = buildAnthropicHeaders({
			apiKey: "fixture-not-a-live-key",
			baseUrl: "https://api.anthropic.com",
			stream: true,
			modelHeaders: {
				"User-Agent": `claude-cli/9.9.9 (${token})`,
				"X-Stainless-Session-Token": stainless,
				"X-Gateway-Token": gateway,
			},
		});
		const seen = {
			// The server repeats the text of the User-Agent's comment alone.
			userAgent: await echoedRejection(
				headers,
				"user-agent",
				sent => `request_${sent.slice(sent.indexOf("(") + 1, -1)}`,
			),
			stainless: await echoedRejection(headers, "x-stainless-session-token", sent => `request_${sent}`),
			// Control: the same kind of value under a name no list holds.
			gateway: await echoedRejection(headers, "x-gateway-token", sent => `request_${sent}`),
		};
		expect(seen).toEqual({
			userAgent: { received: `claude-cli/9.9.9 (${token})`, id: "request_[redacted]", server: "envoy" },
			stainless: { received: stainless, id: "request_[redacted]", server: "envoy" },
			gateway: { received: gateway, id: "request_[redacted]", server: "envoy" },
		});
	});

	it("keeps a User-Agent the product writes itself, Claude Code's or omp's, and redacts one a caller changed", async () => {
		const oauthHeaders = buildAnthropicHeaders({
			apiKey: "fixture-not-a-live-key",
			isOAuth: true,
			baseUrl: "https://api.anthropic.com",
		});
		const seen = {
			claudeCode: await echoedRejection(oauthHeaders, "user-agent", sent => `request ${sent}`),
			omp: await echoedRejection({ "user-agent": USER_AGENT }, "user-agent", sent => `request ${sent}`),
			changed: await echoedRejection(
				{ "user-agent": `${USER_AGENT}-fixture` },
				"user-agent",
				sent => `request ${sent}`,
			),
		};
		expect(seen).toEqual({
			claudeCode: { received: getClaudeCodeUserAgent(), id: `request ${getClaudeCodeUserAgent()}`, server: "envoy" },
			omp: { received: USER_AGENT, id: `request ${USER_AGENT}`, server: "envoy" },
			changed: { received: `${USER_AGENT}-fixture`, id: "request [redacted]", server: "envoy" },
		});
	});

	it("redacts a sent value that begins inside another the server repeats, and keeps the text before it", async () => {
		const key = `s3cret-fixture-${crypto.randomUUID()}`;
		const headers = { "x-api-key": key, "x-flag": "yes" };
		// `id_ye` before the key makes `yes`, the flag, end on the key's first letter.
		const overlapping = await echoedRejection(headers, "x-api-key", sent => `id_ye${sent}`);
		// Control: no sent value ends inside the key.
		const apart = await echoedRejection(headers, "x-api-key", sent => `id_no${sent}`);
		expect({ overlapping: overlapping.id, apart: apart.id }).toEqual({
			overlapping: "id_[redacted]",
			apart: "id_no[redacted]",
		});
	});

	it("redacts two sent keys whole when the end of one is the start of the other", async () => {
		const first = `first-fixture-${crypto.randomUUID()}-SHARED`;
		const second = `SHARED-fixture-${crypto.randomUUID()}`;
		const seen = await echoedRejection(
			{ "x-api-key": first, "x-other-key": second },
			"x-api-key",
			sent => `id_${sent}${second.slice("SHARED".length)}`,
		);
		expect(seen.id).toBe("id_[redacted]");
	});

	it("redacts a key the server names whole when a sent value lies inside it", async () => {
		const seen = await echoedRejection(
			{ "x-flag": "fixture-mid" },
			"x-flag",
			sent => `id sk-ant-${"aB3".repeat(6)}${sent}${"Xy9".repeat(6)}`,
		);
		expect(seen.id).toBe("id [redacted]");
	});

	it("redacts a key-shaped value under a header known to carry no secret, and keeps its ordinary value", async () => {
		const keyShaped = `sk-ant-fixture-${"aB3".repeat(12)}`;
		const shaped = await echoedRejection({ "x-app": keyShaped }, "x-app", sent => `id ${sent}`);
		const ordinary = await echoedRejection({ "x-app": "cli" }, "x-app", sent => `id ${sent}`);
		expect({ shaped, ordinary }).toEqual({
			shaped: { received: keyShaped, id: "id [redacted]", server: "envoy" },
			ordinary: { received: "cli", id: "id cli", server: "envoy" },
		});
	});

	/** An opaque value no key shape matches and no ordinary log word holds (hexadecimal digits after a prefix). */
	const opaqueValue = () => `hyOpaque${crypto.randomUUID().replaceAll("-", "")}`;

	it("keeps Claude Code's User-Agent while its version override is a version, and redacts a credential written there", async () => {
		const opaque = opaqueValue();
		const read = async () => {
			const headers = buildAnthropicHeaders({
				apiKey: "fixture-not-a-live-key",
				isOAuth: true,
				baseUrl: "https://api.anthropic.com",
			});
			return {
				whole: await echoedRejection(headers, "user-agent", sent => `request ${sent}`),
				// The server repeats the version alone.
				alone: await echoedRejection(headers, "user-agent", sent => `request ${sent.split(/[/ ]/)[1]}`),
			};
		};
		const seen: Record<string, unknown> = {};
		await withEnv({ PI_AI_CLAUDE_CODE_VERSION: "2.1.326" }, async () => {
			seen.version = await read();
		});
		await withEnv({ PI_AI_CLAUDE_CODE_VERSION: opaque }, async () => {
			seen.credential = await read();
		});
		const version = "claude-cli/2.1.326 (external, cli)";
		const credential = `claude-cli/${opaque} (external, cli)`;
		expect(seen).toEqual({
			version: {
				whole: { received: version, id: `request ${version}`, server: "envoy" },
				alone: { received: version, id: "request 2.1.326", server: "envoy" },
			},
			credential: {
				whole: { received: credential, id: "request [redacted]", server: "envoy" },
				alone: { received: credential, id: "request [redacted]", server: "envoy" },
			},
		});
	});

	it("redacts the name or the opaque version of a caller's User-Agent product the server repeats alone, and keeps a version", async () => {
		const opaque = opaqueValue();
		const caller = { "user-agent": `hy-client/${opaque}` };
		const seen = {
			version: await echoedRejection(caller, "user-agent", sent => `request ${sent.split("/")[1]}`),
			name: await echoedRejection(caller, "user-agent", sent => `request ${sent.split("/")[0]} denied`),
			// Control: a version is no secret, and is logged as it came.
			number: await echoedRejection({ "user-agent": "hy-client/9.9.9" }, "user-agent", sent => {
				return `request ${sent.split("/")[1]}`;
			}),
		};
		expect(seen).toEqual({
			version: { received: `hy-client/${opaque}`, id: "request [redacted]", server: "envoy" },
			name: { received: `hy-client/${opaque}`, id: "request [redacted] denied", server: "envoy" },
			number: { received: "hy-client/9.9.9", id: "request 9.9.9", server: "envoy" },
		});
	});

	it("redacts a sent credential in the logged path, percent-encoded too, and logs no query", async () => {
		const key = opaqueValue();
		const spaced = `hy spaced ${opaqueValue()}`;
		const seen = {
			path: await rejectedAt({ "x-api-key": key }, "x-api-key", `/private/${key}`, sent => sent),
			encoded: await rejectedAt(
				{ "x-api-key": spaced },
				"x-api-key",
				`/private/${encodeURIComponent(spaced)}`,
				sent => sent,
			),
			// Control: an ordinary path is logged as it came, and a query, here one that names the key, never is.
			query: await rejectedAt({ "x-api-key": key }, "x-api-key", `/v1/messages?capture=${key}`, sent => sent),
		};
		expect(seen).toEqual({
			path: {
				received: key,
				asked: `/private/${key}`,
				url: "<host>/private/[redacted]",
				id: "[redacted]",
				server: "envoy",
			},
			encoded: {
				received: spaced,
				asked: `/private/${encodeURIComponent(spaced)}`,
				url: "<host>/private/[redacted]",
				id: "[redacted]",
				server: "envoy",
			},
			query: {
				received: key,
				asked: `/v1/messages?capture=${key}`,
				url: "<host>/v1/messages",
				id: "[redacted]",
				server: "envoy",
			},
		});
	});

	it("masks a registered credential under a telemetry header's name; an unregistered opaque value there is logged as it came", async () => {
		const registered = `hy-telemetry-${crypto.randomUUID()}`;
		const unregistered = opaqueValue();
		maskKey(registered, "HY_TELEMETRY");
		const seen = {
			registered: await echoedRejection({ "x-stainless-lang": registered }, "x-stainless-lang", sent => sent),
			// The stated limit (PUBLIC_HEADERS in cowork-fetch.ts): a caller's opaque value under a telemetry name.
			unregistered: await echoedRejection({ "x-stainless-lang": unregistered }, "x-stainless-lang", sent => sent),
			// Control: the same value under a name no list holds.
			custom: await echoedRejection({ "x-hy-token": unregistered }, "x-hy-token", sent => sent),
		};
		expect(seen).toEqual({
			registered: { received: registered, id: "[HY_TELEMETRY]", server: "envoy" },
			unregistered: { received: unregistered, id: unregistered, server: "envoy" },
			custom: { received: unregistered, id: "[redacted]", server: "envoy" },
		});
	});
});

describe("e2eSetting", () => {
	it("gives out a setting that is not a secret unmasked: a WebSocket frame that names it arrives as it came", async () => {
		const location = `mask-location-${crypto.randomUUID().slice(0, 8)}`;
		const key = openaiKey();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, bun) {
				return bun.upgrade(request) ? undefined : new Response("upgrade required", { status: 426 });
			},
			websocket: {
				open(socket) {
					socket.send(JSON.stringify({ delta: `the region is ${location}` }));
					// Control: the secret in a success frame is masked.
					socket.send(JSON.stringify({ delta: `the key is ${key}` }));
				},
				message() {},
			},
		});
		try {
			await withEnv(
				{
					E2E: "1",
					OMP_TEST_GOOGLE_CLOUD_LOCATION: location,
					GOOGLE_CLOUD_LOCATION: undefined,
					OMP_TEST_OPENAI_API_KEY: key,
					OPENAI_API_KEY: undefined,
				},
				async () => {
					expect(oauth.e2eSetting("GOOGLE_CLOUD_LOCATION")).toBe(location);
					expect(Bun.env.GOOGLE_CLOUD_LOCATION).toBe(location);
					expect(oauth.e2eApiKey("OPENAI_API_KEY") === key).toBe(true);
					const received: string[] = [];
					const both = Promise.withResolvers<void>();
					const socket = new WebSocket(`ws://127.0.0.1:${server.port}/`);
					socket.onmessage = event => {
						received.push(String(event.data));
						if (received.length === 2) both.resolve();
					};
					await both.promise;
					socket.close();
					const shown = received.map(frame => frame.replaceAll(location, "<location>").replaceAll(key, "<key>"));
					expect(shown).toEqual([
						JSON.stringify({ delta: "the region is <location>" }),
						JSON.stringify({ delta: "the key is [OPENAI_API_KEY]" }),
					]);
				},
			);
		} finally {
			server.stop(true);
		}
	});

	it("gives out nothing unless E2E is a true value", async () => {
		await withEnv({ E2E: "0", OMP_TEST_AWS_REGION: "us-east-1", AWS_REGION: undefined }, () => {
			expect(oauth.e2eSetting("AWS_REGION")).toBeUndefined();
		});
		await withEnv({ E2E: "1", OMP_TEST_AWS_REGION: "us-east-1", AWS_REGION: undefined }, () => {
			expect(oauth.e2eSetting("AWS_REGION")).toBe("us-east-1");
		});
	});
});

describe("the events of a provider stream", () => {
	const secret = "synthetic-stream-key-for-the-reader";
	const halves = [secret.slice(0, 12), secret.slice(12)];

	/** An assistant message as a provider starts it, with `texts` as its text blocks. */
	function startedMessage(texts: readonly string[] = []): AssistantMessage {
		return {
			role: "assistant",
			content: texts.map(text => ({ type: "text" as const, text })),
			api: "openai-responses",
			provider: "openai",
			model: "mask-fixture",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}

	const joinedText = (shown: AssistantMessage) =>
		shown.content.map(part => (part.type === "text" ? part.text : "")).join("");

	/**
	 * Push `parts` through an AssistantMessageEventStream as text deltas, in one content block or one block each, as a
	 * provider builds its message, end the stream with a `done` event or a direct `end(message)`, and read every
	 * surface a reader sees: the deltas joined, the text of each `partial` a delta carries, and the final message's
	 * text joined.
	 */
	async function readStream(parts: readonly string[], oneBlock: boolean, directEnd = false) {
		maskKey(secret, "STREAM_KEY");
		const output = new AssistantMessageEventStream();
		const events = output[Symbol.asyncIterator]();
		const message = startedMessage();
		let deltas = "";
		const partials: string[] = [];
		for (const [index, text] of parts.entries()) {
			const contentIndex = oneBlock ? 0 : index;
			const block = message.content[contentIndex];
			if (block?.type === "text") block.text += text;
			else message.content.push({ type: "text", text });
			output.push({ type: "text_delta", delta: text, contentIndex, partial: message });
			const { value } = await events.next();
			if (value?.type !== "text_delta") throw new Error("expected a text delta");
			deltas += value.delta;
			partials.push(joinedText(value.partial));
			if (oneBlock && index < parts.length - 1) continue;
			const ended = message.content[contentIndex];
			if (ended?.type !== "text") throw new Error("expected a text block");
			output.push({ type: "text_end", contentIndex, content: ended.text, partial: message });
			for (;;) {
				const { value: next } = await events.next();
				if (next?.type === "text_end") break;
				if (next?.type !== "text_delta") throw new Error("expected a held delta or the text end");
				deltas += next.delta;
			}
		}
		if (directEnd) output.end(message);
		else output.push({ type: "done", reason: "stop", message });
		for (;;) {
			const { value: next, done } = await events.next();
			if (done) break;
			if (next?.type === "text_delta") deltas += next.delta;
		}
		return { deltas, partials, final: joinedText(await output.result()) };
	}

	/**
	 * Push two deltas of one block before the reader takes either, as a provider does while the reader is busy, the
	 * provider writing on in its own message: `halves[0]`, then `next`. Then read both events.
	 */
	async function queuedDeltas(next: string) {
		maskKey(secret, "STREAM_KEY");
		const output = new AssistantMessageEventStream();
		const message = startedMessage([halves[0]]);
		const block = message.content[0];
		if (block?.type !== "text") throw new Error("expected a text block");
		output.push({ type: "text_delta", delta: halves[0], contentIndex: 0, partial: message });
		block.text += next;
		output.push({ type: "text_delta", delta: next, contentIndex: 0, partial: message });
		const events = output[Symbol.asyncIterator]();
		try {
			const read = [(await events.next()).value, (await events.next()).value];
			return read.map(event => {
				if (event?.type !== "text_delta") throw new Error("expected two text deltas");
				return { delta: event.delta, partial: joinedText(event.partial) };
			});
		} finally {
			output.push({ type: "done", reason: "stop", message });
			await events.return?.();
		}
	}

	/**
	 * Push `deltas`, each `[contentIndex, text]`, before the reader takes any, the provider writing each into its own
	 * message, then a `done` event; read every text delta, with its partial's text and the deltas' text up to it.
	 */
	async function releasedText(deltas: readonly (readonly [number, string])[]) {
		maskKey(secret, "STREAM_KEY");
		const output = new AssistantMessageEventStream();
		const message = startedMessage();
		for (const [contentIndex, text] of deltas) {
			const block = message.content[contentIndex];
			if (block?.type === "text") block.text += text;
			else message.content.push({ type: "text", text });
			output.push({ type: "text_delta", delta: text, contentIndex, partial: message });
		}
		output.push({ type: "done", reason: "stop", message });
		const seen: { partial: string; upTo: string }[] = [];
		let upTo = "";
		for await (const event of output) {
			if (event.type !== "text_delta") continue;
			upTo += event.delta;
			seen.push({ partial: joinedText(event.partial), upTo });
		}
		return seen;
	}

	/**
	 * Push `halves[0]`, which may begin the secret, as a delta, then end the stream `ending`'s way with a message or an
	 * error that holds the whole secret, and read the deltas, and the final result or the error, as a reader does.
	 */
	async function endAfterPrefix(ending: "error event" | "end()" | "fail(error)" | "done, then end(result)") {
		maskKey(secret, "STREAM_KEY");
		const output = new AssistantMessageEventStream();
		const message = startedMessage([halves[0]]);
		output.push({ type: "text_delta", delta: halves[0], contentIndex: 0, partial: message });
		const final = startedMessage([`${halves[0]} then ${secret}`]);
		if (ending === "error event") {
			const aborted: AssistantMessage = { ...final, stopReason: "aborted", errorMessage: `aborted at ${secret}` };
			output.push({ type: "error", reason: "aborted", error: aborted });
		} else if (ending === "end()") {
			output.end();
		} else if (ending === "fail(error)") {
			output.fail(new Error(`upstream failed at ${secret}`));
		} else {
			output.push({ type: "done", reason: "stop", message: final });
			output.end(final);
		}
		let deltas = "";
		let thrown = "";
		try {
			for await (const event of output) if (event.type === "text_delta") deltas += event.delta;
		} catch (error) {
			thrown = error instanceof Error ? error.message : String(error);
		}
		const result = await output.result().then(
			shown => JSON.stringify(shown),
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		return { deltas, leak: result.includes(secret) || thrown.includes(secret) };
	}

	it("passes ordinary text as it came, and masks a secret cut across two deltas of one block", async () => {
		const ordinary = await readStream(["ordinary ", "text"], false);
		const cut = await readStream(halves, true);
		expect([ordinary.deltas, ordinary.final, cut.deltas, cut.final]).toEqual([
			"ordinary text",
			"ordinary text",
			"[STREAM_KEY]",
			"[STREAM_KEY]",
		]);
	});

	it("keeps a secret out of the partial message each delta carries", async () => {
		const seen = await readStream(halves, true);
		expect({ partials: seen.partials.length, deltas: seen.deltas }).toEqual({ partials: 2, deltas: "[STREAM_KEY]" });
		expect(seen.partials.some(partial => partial.includes(secret))).toBe(false);
	});

	it("keeps a secret cut across two content blocks out of the joined deltas, the partials and the final message", async () => {
		const seen = await readStream(halves, false);
		expect({
			partials: seen.partials.length,
			leakInDeltas: seen.deltas.includes(secret),
			leakInPartials: seen.partials.some(partial => partial.includes(secret)),
			leakInFinal: seen.final.includes(secret),
			masked: [seen.deltas, seen.final],
		}).toEqual({
			partials: 2,
			leakInDeltas: false,
			leakInPartials: false,
			leakInFinal: false,
			masked: ["[STREAM_KEY]", "[STREAM_KEY]"],
		});
	});

	it("delivers a held prefix of a key before the done event", async () => {
		const prefix = await readStream([halves[0]], true);
		expect([prefix.deltas, prefix.final]).toEqual([halves[0], halves[0]]);
	});

	it("delivers ordinary text and a held prefix of a key when a provider calls end(result) directly", async () => {
		const ordinary = await readStream(["ordinary text"], true, true);
		const prefix = await readStream([halves[0]], true, true);
		expect([ordinary.deltas, ordinary.final, prefix.deltas, prefix.final]).toEqual([
			"ordinary text",
			"ordinary text",
			halves[0],
			halves[0],
		]);
	});

	it("masks a key in the final message when a provider calls end(result) directly, as the done event does", async () => {
		const viaEvent = await readStream([secret], true);
		const direct = await readStream([secret], true, true);
		expect([viaEvent.deltas, viaEvent.final, direct.deltas, direct.final]).toEqual([
			"[STREAM_KEY]",
			"[STREAM_KEY]",
			"[STREAM_KEY]",
			"[STREAM_KEY]",
		]);
	});

	for (const ending of ["error event", "end()", "fail(error)", "done, then end(result)"] as const) {
		it(`delivers a held prefix of a key once, and masks what the reader gets, when the stream ends by ${ending}`, async () => {
			expect(await endAfterPrefix(ending)).toEqual({ deltas: halves[0], leak: false });
		});
	}

	it("keeps a queued partial free of the key the provider completes after it", async () => {
		const [first, second] = await queuedDeltas(halves[1]);
		expect({
			deltas: (first?.delta ?? "") + (second?.delta ?? ""),
			secondPartial: second?.partial,
			firstPartialLeaks: first?.partial.includes(secret),
		}).toEqual({ deltas: "[STREAM_KEY]", secondPartial: "[STREAM_KEY]", firstPartialLeaks: false });
	});

	it("keeps ordinary text a provider appends after a queued event", async () => {
		const [first, second] = await queuedDeltas(" ordinary text");
		expect({ deltas: (first?.delta ?? "") + (second?.delta ?? ""), secondPartial: second?.partial }).toEqual({
			deltas: `${halves[0]} ordinary text`,
			secondPartial: `${halves[0]} ordinary text`,
		});
	});

	it("shows in each partial exactly the text the deltas released up to its event", async () => {
		const sequences: (readonly (readonly [number, string])[])[] = [
			[
				[0, halves[0]],
				[0, halves[1]],
			],
			[
				[0, halves[0]],
				[0, " ordinary text"],
			],
			[
				[0, halves[0]],
				[1, halves[1]],
			],
			// The next block's delta releases the held end of the one before it, and holds an end of its own.
			[
				[0, `ordinary ${halves[0]}`],
				[1, `ordinary ${halves[0]}`],
			],
		];
		for (const deltas of sequences) {
			const seen = await releasedText(deltas);
			expect(seen.map(event => event.partial)).toEqual(seen.map(event => event.upTo));
		}
	});

	/**
	 * Seal one tool call whose parsed arguments are `args` (`toolcall_end`), as a provider does, end the stream with
	 * its message, and read the arguments the reader sees: in the sealed call, in the event's partial and in the final
	 * message.
	 */
	async function sealedArguments(args: Record<string, unknown>) {
		const toolCall = { type: "toolCall" as const, id: "call-1", name: "fixture", arguments: args };
		const message = startedMessage();
		message.content.push(toolCall);
		const output = new AssistantMessageEventStream();
		output.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
		output.end(message);
		const { value } = await output[Symbol.asyncIterator]().next();
		if (value?.type !== "toolcall_end") throw new Error("expected the tool call's end");
		const argumentsOf = (shown: AssistantMessage) => {
			const block = shown.content[0];
			return block?.type === "toolCall" ? block.arguments : undefined;
		};
		return {
			sealed: value.toolCall.arguments,
			partial: argumentsOf(value.partial),
			final: argumentsOf(await output.result()),
		};
	}

	it("masks a key a tool call's parsed arguments use as a property name, in place, as it masks one used as a value", async () => {
		maskKey(secret, "STREAM_KEY");
		const asName = await sealedArguments({ before: 1, [secret]: "ordinary", after: 2 });
		// Control: the key as an argument's value.
		const asValue = await sealedArguments({ ordinary: secret });
		const named = { before: 1, "[STREAM_KEY]": "ordinary", after: 2 };
		const valued = { ordinary: "[STREAM_KEY]" };
		expect({ asName, asValue, order: Object.keys(asName.final ?? {}) }).toEqual({
			asName: { sealed: named, partial: named, final: named },
			asValue: { sealed: valued, partial: valued, final: valued },
			order: ["before", "[STREAM_KEY]", "after"],
		});
	});

	/** Fail a stream with an `Error` that names the key, frozen or not, and read what `result()` and a waiting reader get. */
	async function failedWith(frozen: boolean) {
		maskKey(secret, "STREAM_KEY");
		const failure = new Error(`upstream echoed ${secret}`);
		if (frozen) Object.freeze(failure);
		const output = new AssistantMessageEventStream();
		const result = output.result().then(
			() => undefined,
			(error: unknown) => error,
		);
		const reader = output[Symbol.asyncIterator]()
			.next()
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		output.fail(failure);
		const shown = (error: unknown) => ({
			isError: error instanceof Error,
			message: error instanceof Error ? error.message : String(error),
			// Every own property, the stack among them.
			leaks:
				error instanceof Error &&
				Reflect.ownKeys(error).some(key => String(Reflect.get(error, key)).includes(secret)),
		});
		return { result: shown(await result), reader: shown(await reader) };
	}

	it("masks the Error a stream fails with for result() and a waiting reader, a frozen one too", async () => {
		// Control: an Error the mask can change in place.
		const mutable = await failedWith(false);
		const frozen = await failedWith(true);
		const masked = { isError: true, message: "upstream echoed [STREAM_KEY]", leaks: false };
		expect({ mutable, frozen }).toEqual({
			mutable: { result: masked, reader: masked },
			frozen: { result: masked, reader: masked },
		});
	});

	/**
	 * Two keys where the end of the first is the start of the second (`overlap`), or the two apart: as one delta, as
	 * two deltas cut inside the first key, as two deltas cut where the first key ends (the second may still go on from
	 * inside it), in the delta's partial and the final message, and in a fetch response's header and body.
	 */
	async function twoKeys(overlap: boolean) {
		const first = "HYfirstT4kSHARED";
		const second = "SHAREDtailB9K420";
		maskKey(first, "HY_ONE");
		maskKey(second, "HY_TWO");
		const raw = overlap ? `${first}${second.slice("SHARED".length)}` : `${first} ${second}`;
		const whole = await readStream([raw], true);
		const inside = await readStream([raw.slice(0, 5), raw.slice(5)], true);
		const after = await readStream([raw.slice(0, first.length), raw.slice(first.length)], true);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(raw, { headers: { "request-id": raw } }),
		});
		try {
			const response = await fetch(server.url);
			return {
				delta: whole.deltas,
				inside: inside.deltas,
				after: after.deltas,
				partial: whole.partials.at(-1),
				final: whole.final,
				header: response.headers.get("request-id"),
				body: await response.text(),
			};
		} finally {
			await server.stop(true);
		}
	}

	it("masks two keys that overlap as one run named by both, the end of the second included", async () => {
		const overlapping = await twoKeys(true);
		// Control: the same keys apart are masked one by one.
		const apart = await twoKeys(false);
		const each = (shown: string) => ({
			delta: shown,
			inside: shown,
			after: shown,
			partial: shown,
			final: shown,
			header: shown,
			body: shown,
		});
		expect({ overlapping, apart }).toEqual({
			overlapping: each("[HY_ONE+HY_TWO]"),
			apart: each("[HY_ONE] [HY_TWO]"),
		});
	});
});

describe("fetch", () => {
	for (const override of [false, true]) {
		it(`masks a GET body and keeps it, ${override ? "when the init's GET overrides a HEAD Request" : "for a GET Request"}`, async () => {
			const key = "mask-fetch-method-credential";
			const methods: string[] = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					methods.push(request.method);
					return new Response(`ordinary ${key} text`);
				},
			});
			try {
				maskKey(key, "FETCH_KEY");
				const request = new Request(server.url, { method: override ? "HEAD" : "GET" });
				const response = await fetch(request, { method: "GET" });
				expect({ methods, status: response.status, body: await response.text() }).toEqual({
					methods: ["GET"],
					status: 200,
					body: "ordinary [FETCH_KEY] text",
				});
			} finally {
				await server.stop(true);
			}
		});
	}
});
