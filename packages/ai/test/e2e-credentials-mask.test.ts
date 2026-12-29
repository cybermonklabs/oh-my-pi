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
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { CodexApiError } from "@oh-my-pi/pi-ai/providers/openai-codex/response-handler";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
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
							{ messages: [{ role: "user", content: "test", timestamp: 1 }] },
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

	/**
	 * Push `parts` through an AssistantMessageEventStream as text deltas, in one content block or one block each, as a
	 * provider builds its message, and read every surface a reader sees: the deltas joined, the text of each `partial`
	 * a delta carries, and the final message's text joined.
	 */
	async function readStream(parts: readonly string[], oneBlock: boolean) {
		maskKey(secret, "STREAM_KEY");
		const output = new AssistantMessageEventStream();
		const events = output[Symbol.asyncIterator]();
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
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
		const joinedText = (shown: AssistantMessage) =>
			shown.content.map(part => (part.type === "text" ? part.text : "")).join("");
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
		output.push({ type: "done", reason: "stop", message });
		return { deltas, partials, final: joinedText(await output.result()) };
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
