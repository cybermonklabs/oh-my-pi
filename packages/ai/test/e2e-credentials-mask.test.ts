/**
 * A secret the live-provider legs give out (oauth.ts) reaches no byte a provider reads back as it came, by any field:
 * the body whatever its content-encoding, the reason phrase, a header's value or name, an error event inside a
 * successful stream, the text a client assembles from a stream's deltas and the partial message of each event, the
 * Cowork rejection log. Settings that are not secrets reach the test as they came. Each row holds its control: the
 * same upstream without the echo.
 *
 * A secret repeated encoded (percent-encoded or form-encoded, in any mix, any number of times over, each character at
 * a depth of its own, a `%` escape of its own kept as it came or decoded) is masked in every text the mask reads: a
 * header's name and value, a reason phrase, a response's URL, a body (an escape a chunk cuts off included), a WebSocket
 * frame or close reason, a stream's deltas (an escape a delta cuts off included) and the text each partial message
 * shows from them, an error and the final message of a stream, and the Cowork log. An error's copy keeps its message,
 * class, code, cause and stack, and every print of it gives the masked text it gave first. The limit: a secret in any
 * other encoding (base64, a JSON `\u` escape, an HTML entity) reaches the reader so written (./helpers/key-mask.ts).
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
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import { endpoint, send, sse, textEvents } from "./fixtures/openai-responses-server";
import { withEnv } from "./helpers";
import { maskedError, maskKey, maskKeys, withoutMasking } from "./helpers/key-mask";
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

/** `text` percent-encoded `times` times over, each time by `encodeURIComponent`. */
function encodedTimes(text: string, times: number): string {
	let encoded = text;
	for (let time = 0; time < times; time++) encoded = encodeURIComponent(encoded);
	return encoded;
}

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
					const model: Model<"openai-responses"> = {
						...(getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">),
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
						const init: RequestInit & { tls: { ca: string; serverName: string } } = {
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
						};
						const response = await coworkFetch(`https://127.0.0.1:${port}/${index}`, init);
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
					const init: RequestInit & { tls: { ca: string; serverName: string } } = {
						method: "POST",
						headers,
						tls: { ca: cert, serverName: "localhost" },
					};
					const response = await coworkFetch(`https://127.0.0.1:${port}${target}`, init);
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

	it("logs a path's endpoint and no segment a caller wrote before it, a path it did not build as its host alone, and never the query", async () => {
		const pathOnly = `hy-gateway-${crypto.randomUUID()}`;
		const shared = opaqueValue();
		const shaped = `sk-ant-${"hy".repeat(20)}`;
		const other = { "x-api-key": `hy-other-${crypto.randomUUID()}` };
		const ordinary = () => "req_ordinary";
		const seen = {
			// A gateway's key in the base path alone: the request's header carries a different key.
			pathOnly: await rejectedAt(other, "x-api-key", `/${pathOnly}/v1/messages`, ordinary),
			// The same value sent under a header too, after an ordinary segment.
			alsoSent: await rejectedAt({ "x-api-key": shared }, "x-api-key", `/gateway/${shared}/v1/messages`, ordinary),
			// A key-shaped value in the base path alone.
			shaped: await rejectedAt(other, "x-api-key", `/${shaped}/v1/messages`, ordinary),
			// A path the provider does not build (the key between the endpoint's segments): the host alone.
			unbuilt: await rejectedAt(other, "x-api-key", `/v1/${pathOnly}/messages`, ordinary),
			// Control: the endpoint itself is logged as it is; a query, here one that names the key, never is.
			endpoint: await rejectedAt({ "x-api-key": shared }, "x-api-key", `/v1/messages?capture=${shared}`, ordinary),
		};
		// The same target on a line that bypasses the transport (plain http, to a port that refuses).
		const bypassed: unknown[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message === "cowork transport bypassed") bypassed.push((details as { url?: unknown } | undefined)?.url);
		});
		try {
			await coworkFetch(`http://127.0.0.1:1/${pathOnly}/v1/messages`, { method: "POST", headers: other }).catch(
				() => undefined,
			);
		} finally {
			spy.mockRestore();
		}
		const shown = Object.fromEntries(
			Object.entries(seen).map(([arm, logged]) => [arm, { asked: logged.asked, url: logged.url, id: logged.id }]),
		);
		expect({ shown, bypassed }).toEqual({
			shown: {
				pathOnly: { asked: `/${pathOnly}/v1/messages`, url: "<host>/[redacted]/v1/messages", id: "req_ordinary" },
				alsoSent: {
					asked: `/gateway/${shared}/v1/messages`,
					url: "<host>/[redacted]/[redacted]/v1/messages",
					id: "req_ordinary",
				},
				shaped: { asked: `/${shaped}/v1/messages`, url: "<host>/[redacted]/v1/messages", id: "req_ordinary" },
				unbuilt: { asked: `/v1/${pathOnly}/messages`, url: "<host>", id: "req_ordinary" },
				endpoint: { asked: `/v1/messages?capture=${shared}`, url: "<host>/v1/messages", id: "req_ordinary" },
			},
			bypassed: ["127.0.0.1:1/[redacted]/v1/messages"],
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

	it("redacts a sent credential a server repeats percent-encoded in any letter case or form-encoded, and one the path holds so", async () => {
		const spaced = `hy key=${opaqueValue()}`;
		const slashed = `hy/key/${opaqueValue()}`;
		/** `text` with every character a percent escape, the hex digits of each in alternating letter case. */
		const everyEscaped = (text: string) =>
			[...text]
				.map((char, index) => {
					const hex = char.charCodeAt(0).toString(16).padStart(2, "0");
					return `%${index % 2 === 0 ? hex.toLowerCase() : hex.toUpperCase()}`;
				})
				.join("");
		const lowerHex = (text: string) => encodeURIComponent(text).replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase());
		/** What the server echoes in its request-id, for the value each arm's header sent. */
		const echoes: Record<string, [sent: string, echoed: string]> = {
			upper: [slashed, encodeURIComponent(slashed)],
			lower: [slashed, lowerHex(slashed)],
			every: [slashed, everyEscaped(slashed)],
			// As the URL parser writes a path: the space as %20, the "=" kept.
			parsed: [spaced, spaced.replace(" ", "%20")],
			// As a form encoder writes it: the space as "+".
			form: [spaced, spaced.replace(" ", "+")],
			// A key no header sent, its dashes escaped.
			keyShape: [slashed, `sk%2dant%2d${"aB3".repeat(12)}`],
			// Control: an ordinary request-id, escapes in it, is logged as it came.
			ordinary: [slashed, "ordinary%2fid+%20"],
		};
		const ids: Record<string, unknown> = {};
		for (const [arm, [sent, echoed]] of Object.entries(echoes)) {
			ids[arm] = (
				await rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => `req ${echoed} end`)
			).id;
		}
		// The key in the base path, as the URL parser writes it and in lower-case hex.
		const paths = {
			parsed: await rejectedAt({ "x-api-key": spaced }, "x-api-key", `/${spaced}/v1/messages`, () => "req_ordinary"),
			lowerHex: await rejectedAt(
				{ "x-api-key": slashed },
				"x-api-key",
				`/${lowerHex(slashed)}/v1/messages`,
				() => "req_ordinary",
			),
		};
		const redacted = "req [redacted] end";
		expect({
			ids,
			paths: { parsed: paths.parsed.url, lowerHex: paths.lowerHex.url },
			asked: [paths.parsed.asked, paths.lowerHex.asked],
		}).toEqual({
			ids: {
				upper: redacted,
				lower: redacted,
				every: redacted,
				parsed: redacted,
				form: redacted,
				keyShape: redacted,
				ordinary: "req ordinary%2fid+%20 end",
			},
			paths: { parsed: "<host>/[redacted]/v1/messages", lowerHex: "<host>/[redacted]/v1/messages" },
			asked: [`/${spaced.replace(" ", "%20")}/v1/messages`, `/${lowerHex(slashed)}/v1/messages`],
		});
	});

	it("redacts a sent credential a server repeats percent-encoded twice, 4 times over, or twice after a form encoder (control: encoded once)", async () => {
		const sent = `hy key/${opaqueValue()}+=`;
		const lowerHex = (text: string) => text.replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase());
		/** What the server echoes in its request-id, for the value the header sent. */
		const echoes = {
			// Control: encoded once, which one decode reads.
			once: encodedTimes(sent, 1),
			twice: encodedTimes(sent, 2),
			fourTimes: encodedTimes(sent, 4),
			// Form-encoded (the space as "+"), then percent-encoded with lower-case hex digits.
			formTwice: lowerHex(encodeURIComponent(new URLSearchParams({ v: sent }).toString().slice(2))),
		};
		const ids: Record<string, unknown> = {};
		for (const [arm, echoed] of Object.entries(echoes)) {
			// Outside the key mask: the row reads what cowork-fetch logs of the header the server sent.
			const seen = await withoutMasking(() =>
				rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => `req ${echoed} end`),
			);
			ids[arm] = seen.id;
		}
		expect(ids).toEqual({
			once: "req [redacted] end",
			twice: "req [redacted] end",
			fourTimes: "req [redacted] end",
			formTwice: "req [redacted] end",
		});
	});

	it("redacts a sent credential a server repeats percent-encoded 5 or 9 times over: it decodes until no escape is left (control: an ordinary request-id with an escape)", async () => {
		const sent = `hy key/${opaqueValue()}+=`;
		const echoes = {
			fiveTimes: `req ${encodedTimes(sent, 5)} end`,
			nineTimes: `req ${encodedTimes(sent, 9)} end`,
			ordinary: "req%2Fordinary",
		};
		const ids: Record<string, unknown> = {};
		const received: unknown[] = [];
		for (const [arm, echoed] of Object.entries(echoes)) {
			// Outside the key mask: the row reads what cowork-fetch logs of the header the server sent.
			const seen = await withoutMasking(() =>
				rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => echoed),
			);
			ids[arm] = seen.id;
			received.push(seen.received);
		}
		expect({ ids, received }).toEqual({
			ids: { fiveTimes: "req [redacted] end", nineTimes: "req [redacted] end", ordinary: "req%2Fordinary" },
			received: [sent, sent, sent],
		});
	});

	it("redacts a sent credential a server repeats as a form value that wraps part-percent-encoded text, where a + stands for a space in one layer and for itself in another (control: an ordinary request-id)", async () => {
		const sent = `cowork alpha+${opaqueValue()}/end`;
		// The inner text keeps its space and its "+" and escapes the slash; a form encoder then writes the space as "+"
		// and the "+" as %2B.
		const mixed = new URLSearchParams({ v: sent.replace("/", "%2F") }).toString().slice(2);
		const echoes = {
			mixed: `req ${mixed} end`,
			mixedTwice: `req ${encodeURIComponent(mixed)} end`,
			ordinary: "req+ordinary%2Bid%2Fend",
		};
		const ids: Record<string, unknown> = {};
		const received: unknown[] = [];
		for (const [arm, echoed] of Object.entries(echoes)) {
			// Outside the key mask: the row reads what cowork-fetch logs of the header the server sent.
			const seen = await withoutMasking(() =>
				rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => echoed),
			);
			ids[arm] = seen.id;
			received.push(seen.received);
		}
		expect({
			// The instrument: the echo reads, form-decoded and then percent-decoded, as the value sent.
			decodes: decodeURIComponent(new URLSearchParams(`v=${mixed}`).get("v") ?? "") === sent,
			ids,
			received,
		}).toEqual({
			decodes: true,
			ids: { mixed: "req [redacted] end", mixedTwice: "req [redacted] end", ordinary: "req+ordinary%2Bid%2Fend" },
			received: [sent, sent, sent],
		});
	});

	it("redacts a sent credential that holds a percent escape of its own, repeated as a URL parser writes it or with one character encoded twice (control: the same without its own escape, and an ordinary request-id)", async () => {
		const own = `hy%2Fown{${opaqueValue()}}`;
		const uneven = `hy-tag%2F-tail/${opaqueValue()}`;
		const plain = `hy/plain{${opaqueValue()}}`;
		/** `value` as the URL parser writes it in a path: its own escape kept, each brace escaped. */
		const inPath = (value: string) => new URL(`https://h.example/${value}`).pathname.slice(1);
		/** What the server echoes in its request-id, for the value each arm's header sent. */
		const echoes: Record<string, [sent: string, echoed: string]> = {
			ownPath: [own, inPath(own)],
			// Its own escape as it came, and the slash encoded twice.
			uneven: [uneven, uneven.replace("/", encodedTimes("/", 2))],
			// Control: the same without an escape of its own.
			plainPath: [plain, inPath(plain)],
			// Control: an ordinary request-id with escapes, while the credential with its own escape is sent.
			ordinary: [own, "ordinary%2Fid%257B"],
		};
		const ids: Record<string, unknown> = {};
		const received: unknown[] = [];
		for (const [arm, [sent, echoed]] of Object.entries(echoes)) {
			// Outside the key mask: the row reads what cowork-fetch logs of the header the server sent.
			const seen = await withoutMasking(() =>
				rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => `req ${echoed} end`),
			);
			ids[arm] = seen.id;
			received.push(seen.received);
		}
		expect({
			// The instrument: no echo is the value as it was sent.
			changed: [echoes.ownPath, echoes.uneven, echoes.plainPath].map(([sent, echoed]) => sent !== echoed),
			ids,
			received,
		}).toEqual({
			changed: [true, true, true],
			ids: {
				ownPath: "req [redacted] end",
				uneven: "req [redacted] end",
				plainPath: "req [redacted] end",
				ordinary: "req ordinary%2Fid%257B end",
			},
			received: [own, uneven, plain, own],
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

	it("keeps every argument when a masked name is one another argument already has: the masked name takes a suffix", async () => {
		maskKey(secret, "STREAM_KEY");
		const colliding = await sealedArguments({
			[secret]: "from the key's name",
			"[STREAM_KEY]": "from an ordinary name",
			"[STREAM_KEY]#2": "from a suffixed name",
		});
		// Control: no other argument has the masked name.
		const apart = await sealedArguments({ [secret]: "from the key's name", ordinary: "from an ordinary name" });
		const named = {
			"[STREAM_KEY]#3": "from the key's name",
			"[STREAM_KEY]": "from an ordinary name",
			"[STREAM_KEY]#2": "from a suffixed name",
		};
		const distinct = { "[STREAM_KEY]": "from the key's name", ordinary: "from an ordinary name" };
		expect({ colliding, apart, order: Object.keys(colliding.final ?? {}) }).toEqual({
			colliding: { sealed: named, partial: named, final: named },
			apart: { sealed: distinct, partial: distinct, final: distinct },
			order: ["[STREAM_KEY]#3", "[STREAM_KEY]", "[STREAM_KEY]#2"],
		});
	});

	/** What a reader gets of the error a stream failed with (`failedChains`). */
	interface FailedRead {
		chain: unknown[];
		errors: string[] | undefined;
		leaks: boolean;
		itself: boolean;
	}

	/**
	 * Fail a stream with `error` and read what `result()` and a waiting reader get: the message of each link of its
	 * cause chain (a part the mask did not copy shows as the text that stands for it), the messages of an
	 * AggregateError's errors, whether Bun's printout of it names the key anywhere, and whether it is `error` itself.
	 */
	async function failedChains(error: Error): Promise<{ result: FailedRead; reader: FailedRead; shown: unknown }> {
		maskKey(secret, "STREAM_KEY");
		const output = new AssistantMessageEventStream();
		const result = output.result().then(
			() => undefined,
			(failure: unknown) => failure,
		);
		const reader = output[Symbol.asyncIterator]()
			.next()
			.then(
				() => undefined,
				(failure: unknown) => failure,
			);
		output.fail(error);
		const message = (link: Error) => {
			try {
				return link.message;
			} catch {
				return "<message unreadable>";
			}
		};
		const read = (failure: unknown): FailedRead => {
			const chain: unknown[] = [];
			let link = failure;
			while (link !== undefined && chain.length < 16) {
				chain.push(link instanceof Error ? message(link) : link);
				link = link instanceof Error ? link.cause : undefined;
			}
			const errors = failure instanceof AggregateError ? [...failure.errors].map(item => message(item)) : undefined;
			return {
				chain,
				errors,
				leaks: Bun.inspect(failure, { depth: 32 }).includes(secret),
				itself: failure === error,
			};
		};
		return { result: read(await result), reader: read(await reader), shown: await result };
	}

	it("gives result() and a waiting reader a masked copy of the whole error, frozen causes, a DOMException and an AggregateError's errors too, and changes nothing in the provider's error", async () => {
		const echoed = (text = "provider echoed") => new Error(`${text} ${secret}`);
		const writableCause = echoed();
		let long = echoed("bottom");
		for (let level = 0; level < 11; level++) long = new Error(`level ${level}`, { cause: long });
		const errors = {
			// Control: an error and a cause the mask could change in place.
			writable: new Error("fixture failure", { cause: writableCause }),
			frozen: new Error("fixture failure", { cause: Object.freeze(echoed()) }),
			deep: new Error("fixture failure", {
				cause: Object.freeze(new Error("upstream failed", { cause: Object.freeze(echoed()) })),
			}),
			// A DOMException keeps its name and message off its own properties.
			dom: new DOMException(`provider echoed ${secret}`, "NetworkError"),
			aggregate: new AggregateError([echoed("first"), Object.freeze(echoed("second"))], "fixture failures"),
			// Eleven levels of causes: the copy stops at a fixed depth.
			long,
		};
		const seen: Record<string, { result: FailedRead; reader: FailedRead }> = {};
		let dom: unknown;
		for (const [arm, error] of Object.entries(errors)) {
			const { shown, ...read } = await failedChains(error);
			seen[arm] = read;
			if (arm === "dom") dom = shown;
		}
		const copy = (chain: unknown[], errors?: string[]) => {
			const read = { chain, errors, leaks: false, itself: false };
			return { result: read, reader: read };
		};
		const cause = "provider echoed [STREAM_KEY]";
		expect({
			seen,
			dom:
				dom instanceof DOMException
					? { name: dom.name, code: dom.code, message: dom.message }
					: "not a DOMException",
			untouched: writableCause.message === `provider echoed ${secret}` && errors.writable.cause === writableCause,
		}).toEqual({
			seen: {
				writable: copy(["fixture failure", cause]),
				frozen: copy(["fixture failure", cause]),
				deep: copy(["fixture failure", "upstream failed", cause]),
				dom: copy([cause]),
				aggregate: copy(["fixture failures"], ["first [STREAM_KEY]", "second [STREAM_KEY]"]),
				long: copy([
					...Array.from({ length: 9 }, (_, index) => `level ${10 - index}`),
					"[Error deeper than 8 levels, not copied by the key mask]",
				]),
			},
			dom: { name: "NetworkError", code: 19, message: cause },
			untouched: true,
		});
	});

	/** Fail a stream with `error` and give back what `result()` and a waiting reader get. */
	async function failureCopies(error: unknown): Promise<unknown[]> {
		maskKey(secret, "STREAM_KEY");
		const output = new AssistantMessageEventStream();
		const result = output.result().then(
			() => undefined,
			(failure: unknown) => failure,
		);
		const reader = output[Symbol.asyncIterator]()
			.next()
			.then(
				() => undefined,
				(failure: unknown) => failure,
			);
		output.fail(error);
		return [await result, await reader];
	}

	it("names a part the error copy leaves out by a kind with each secret masked: an unsupported object, and one past the copy's depth", async () => {
		// A class whose name holds the key.
		class Echo {}
		Object.defineProperty(Echo, "name", { value: `Echo ${secret}` });
		// Control: an ordinary class whose instance holds the key in a field.
		class Ordinary {
			held = `held ${secret}`;
		}
		let deep: unknown = new Echo();
		for (let level = 0; level < 9; level++) deep = new Error(`level ${level}`, { cause: deep });
		/** The last link of the cause chain of each copy: the placeholder for the part not copied. */
		const placeholders = async (error: unknown) =>
			(await failureCopies(error)).map(copy => {
				let link = copy;
				while (link instanceof Error) link = link.cause;
				return link;
			});
		expect({
			unsupported: await placeholders(new Error("fixture failure", { cause: new Echo() })),
			deep: await placeholders(deep),
			ordinary: await placeholders(new Error("fixture failure", { cause: new Ordinary() })),
		}).toEqual({
			unsupported: Array(2).fill("[Echo [STREAM_KEY] not copied by the key mask]"),
			deep: Array(2).fill("[Echo [STREAM_KEY] deeper than 8 levels, not copied by the key mask]"),
			ordinary: Array(2).fill("[Ordinary not copied by the key mask]"),
		});
	});

	it("masks a secret in an Error's own property name and keeps the property's value, as on a literal-object cause", async () => {
		const echoName = `echo ${secret}`;
		const named = await failureCopies(Object.assign(new Error("fixture failure"), { [echoName]: "value kept" }));
		// Control: the same name on a literal-object cause.
		const literal = await failureCopies(new Error("fixture failure", { cause: { [echoName]: "value kept" } }));
		const echoed = (held: unknown) => Object.entries(held as object).filter(([name]) => name.startsWith("echo"));
		expect({
			named: named.map(copy => echoed(copy)),
			literal: literal.map(copy => echoed((copy as Error).cause)),
		}).toEqual({
			named: Array(2).fill([["echo [STREAM_KEY]", "value kept"]]),
			literal: Array(2).fill([["echo [STREAM_KEY]", "value kept"]]),
		});
	});

	it("masks a secret in the name an Error's class gives it and keeps the class; an ordinary Error still reads its name Error", async () => {
		class EchoError extends Error {}
		Object.defineProperty(EchoError.prototype, "name", { value: `Echo ${secret}` });
		const classed = await failureCopies(new EchoError("fixture failure"));
		// Control: an ordinary Error with the key in its message.
		const ordinary = await failureCopies(new Error(`fixture ${secret}`));
		const shown = (copy: unknown) => ({
			name: (copy as Error).name,
			message: (copy as Error).message,
			classKept: copy instanceof EchoError,
			error: copy instanceof Error,
		});
		expect({
			classed: classed.map(shown),
			ordinary: ordinary.map(shown),
			untouched: EchoError.prototype.name === `Echo ${secret}`,
		}).toEqual({
			classed: Array(2).fill({
				name: "Echo [STREAM_KEY]",
				message: "fixture failure",
				classKept: true,
				error: true,
			}),
			ordinary: Array(2).fill({
				name: "Error",
				message: "fixture [STREAM_KEY]",
				classKept: false,
				error: true,
			}),
			untouched: true,
		});
	});

	it("masks a secret an error repeats percent-encoded, once or 4 times over or form-encoded, as one repeated as it came", async () => {
		const token = `1//stream refresh+${crypto.randomUUID()}=`;
		maskKey(token, "STREAM_REFRESH");
		const echoes = {
			// Control: the token as it came.
			raw: token,
			once: encodedTimes(token, 1),
			lowerHex: encodedTimes(token, 1).replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase()),
			fourTimes: encodedTimes(token, 4),
			// As a form encoder writes it: the space as "+".
			form: new URLSearchParams({ t: token }).toString().slice(2),
		};
		const seen: Record<string, unknown[]> = {};
		for (const [arm, echo] of Object.entries(echoes)) {
			const copies = await failureCopies(new Error(`endpoint refused refresh_token=${echo} here`));
			seen[arm] = copies.map(copy => (copy as Error).message);
		}
		const masked = Array(2).fill("endpoint refused refresh_token=[STREAM_REFRESH] here");
		expect(seen).toEqual({ raw: masked, once: masked, lowerHex: masked, fourTimes: masked, form: masked });
	});

	it("masks a secret an error repeats percent-encoded 5 or 9 times over: it decodes until no escape is left, and keeps ordinary text with escapes as it came", async () => {
		const token = `1//stream deep+${crypto.randomUUID()}=`;
		maskKey(token, "STREAM_DEEP");
		const texts = {
			fiveTimes: `endpoint refused refresh_token=${encodedTimes(token, 5)}`,
			nineTimes: `endpoint refused refresh_token=${encodedTimes(token, 9)}`,
			// Controls: ordinary text with escapes in it, once and 9 times over.
			ordinary: "ordinary%2fid+%20 text",
			ordinaryNineTimes: `ordinary ${encodedTimes("a/b c", 9)}`,
		};
		const seen: Record<string, unknown[]> = {};
		for (const [arm, text] of Object.entries(texts)) {
			seen[arm] = (await failureCopies(new Error(text))).map(copy => (copy as Error).message);
		}
		const masked = Array(2).fill("endpoint refused refresh_token=[STREAM_DEEP]");
		expect(seen).toEqual({
			fiveTimes: masked,
			nineTimes: masked,
			ordinary: Array(2).fill(texts.ordinary),
			ordinaryNineTimes: Array(2).fill(texts.ordinaryNineTimes),
		});
	});

	it("masks a secret an error repeats as a form value that wraps part-percent-encoded text, for result() and a waiting reader: a + stands for a space in one layer and for itself in another", async () => {
		const token = `stream alpha+${crypto.randomUUID()}/end`;
		maskKey(token, "STREAM_MIXED");
		// The inner text keeps its space and its "+" and escapes the slash; a form encoder then writes the space as "+"
		// and the "+" as %2B.
		const mixed = new URLSearchParams({ v: token.replace("/", "%2F") }).toString().slice(2);
		const texts = {
			// Control: the token as it came.
			raw: `refused ${token}`,
			mixed: `refused ${mixed}`,
			mixedTwice: `refused ${encodeURIComponent(mixed)}`,
			// Control: ordinary text with a "+", a %2B and a %2F.
			ordinary: "refused stream+alpha%2Bordinary%2Fend",
		};
		const seen: Record<string, unknown[]> = {};
		for (const [arm, text] of Object.entries(texts)) {
			seen[arm] = (await failureCopies(new Error(text))).map(copy => (copy as Error).message);
		}
		const masked = Array(2).fill("refused [STREAM_MIXED]");
		expect({
			// The instrument: the echo reads, form-decoded and then percent-decoded, as the token.
			decodes: decodeURIComponent(new URLSearchParams(`v=${mixed}`).get("v") ?? "") === token,
			seen,
		}).toEqual({
			decodes: true,
			seen: { raw: masked, mixed: masked, mixedTwice: masked, ordinary: Array(2).fill(texts.ordinary) },
		});
	});

	it("masks a secret that holds a percent escape of its own, repeated as a URL parser writes it or with one character encoded twice, for result() and a waiting reader and in a response's URL (control: the same without its own escape, and ordinary text with escapes)", async () => {
		const own = `own%2Fkey ${crypto.randomUUID()}`;
		const ownPath = `own%2Fpath{${crypto.randomUUID()}}`;
		const uneven = `own-tag%2F-tail/${crypto.randomUUID()}`;
		const plain = `plain/key ${crypto.randomUUID()}`;
		maskKey(own, "STREAM_OWN");
		maskKey(ownPath, "STREAM_OWN_PATH");
		maskKey(uneven, "STREAM_UNEVEN");
		maskKey(plain, "STREAM_PLAIN");
		/** `value` as the URL parser writes it in a query (its space as %20) or a path (each brace escaped). */
		const inQuery = (value: string) => new URL(`https://h.example/?t=${value}`).search.slice(3);
		const inPath = (value: string) => new URL(`https://h.example/${value}`).pathname.slice(1);
		const echoes = {
			ownQuery: inQuery(own),
			ownPath: inPath(ownPath),
			// Its own escape as it came, and the slash encoded twice.
			uneven: uneven.replace("/", encodedTimes("/", 2)),
			// Control: the same without an escape of its own.
			plainQuery: inQuery(plain),
		};
		const seen: Record<string, unknown[]> = {};
		for (const [arm, echo] of Object.entries({ ...echoes, ordinary: "ordinary%2Fid%20text%252F" })) {
			seen[arm] = (await failureCopies(new Error(`refused ${echo}`))).map(copy => (copy as Error).message);
		}
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
		const urls: Record<string, string> = {};
		try {
			for (const [arm, value] of Object.entries({ own, plain })) {
				const response = await fetch(`${server.url.origin}/?t=${value}`);
				await response.text();
				urls[arm] = response.url.slice(server.url.origin.length);
			}
		} finally {
			await server.stop(true);
		}
		expect({
			// The instrument: no echo is the secret as it was given out.
			changed: [echoes.ownQuery !== own, echoes.ownPath !== ownPath, echoes.uneven !== uneven],
			seen,
			urls,
		}).toEqual({
			changed: [true, true, true],
			seen: {
				ownQuery: Array(2).fill("refused [STREAM_OWN]"),
				ownPath: Array(2).fill("refused [STREAM_OWN_PATH]"),
				uneven: Array(2).fill("refused [STREAM_UNEVEN]"),
				plainQuery: Array(2).fill("refused [STREAM_PLAIN]"),
				ordinary: Array(2).fill("refused ordinary%2Fid%20text%252F"),
			},
			urls: { own: "/?t=[STREAM_OWN]", plain: "/?t=[STREAM_PLAIN]" },
		});
	});

	it("masks a secret in the description of an Error's symbol property name and of a symbol it holds, and keeps an ordinary symbol and its value", async () => {
		const named = Symbol(`echo ${secret}`);
		const ordinary = Symbol("ordinary");
		const plain = Symbol("plain");
		const original = Object.assign(new Error("fixture failure"), {
			[named]: "value kept",
			held: Symbol(`held ${secret}`),
			// Controls: an ordinary symbol name and an ordinary symbol value stay the same symbols.
			[ordinary]: "control",
			plainHeld: plain,
		});
		const shown = (copy: unknown) => {
			if (!(copy instanceof Error)) return "not an Error";
			const held: unknown = Reflect.get(copy, "held");
			return {
				names: Object.getOwnPropertySymbols(copy).map(symbol => [symbol.description, Reflect.get(copy, symbol)]),
				held: typeof held === "symbol" ? held.description : held,
				ordinaryKept: Reflect.get(copy, ordinary) === "control",
				plainKept: Reflect.get(copy, "plainHeld") === plain,
				leaks: Bun.inspect(copy).includes(secret),
			};
		};
		const copies = await failureCopies(original);
		expect({
			copies: copies.map(shown),
			untouched: Reflect.get(original, named) === "value kept" && original.held.description === `held ${secret}`,
		}).toEqual({
			copies: Array(2).fill({
				names: [
					["echo [STREAM_KEY]", "value kept"],
					["ordinary", "control"],
				],
				held: "held [STREAM_KEY]",
				ordinaryKept: true,
				plainKept: true,
				leaks: false,
			}),
			untouched: true,
		});
	});

	it("masks a secret in the text an Error's number, bigint and function values convert to, and keeps values whose text holds none", async () => {
		const pin = "73519046288153";
		maskKey(pin, "STREAM_PIN");
		function echoPin() {
			return "73519046288153";
		}
		const named = () => "ordinary body";
		Object.defineProperty(named, "name", { value: `named ${secret}` });
		const callback = () => "ordinary body";
		const original = Object.assign(new Error("fixture failure"), {
			number: Number(pin),
			bigint: BigInt(pin),
			source: echoPin,
			named,
			// Controls: values whose text holds no secret stay what they are.
			count: 42,
			flag: true,
			callback,
		});
		const shown = (copy: unknown) => {
			if (!(copy instanceof Error)) return "not an Error";
			const source: unknown = Reflect.get(copy, "source");
			return {
				number: Reflect.get(copy, "number"),
				bigint: Reflect.get(copy, "bigint"),
				sourceMasked: typeof source === "string" && source.includes("[STREAM_PIN]") && !source.includes(pin),
				namedIsText: typeof Reflect.get(copy, "named") === "string",
				count: Reflect.get(copy, "count"),
				flag: Reflect.get(copy, "flag"),
				callbackKept: Reflect.get(copy, "callback") === callback,
				leaks: [pin, secret].some(text => Bun.inspect(copy).includes(text)),
			};
		};
		const copies = await failureCopies(original);
		expect({
			copies: copies.map(shown),
			untouched: original.number === Number(pin) && original.named === named,
		}).toEqual({
			copies: Array(2).fill({
				number: "[STREAM_PIN]",
				bigint: "[STREAM_PIN]",
				sourceMasked: true,
				namedIsText: true,
				count: 42,
				flag: true,
				callbackKept: true,
				leaks: false,
			}),
			untouched: true,
		});
	});

	it("masks a secret in the description of a symbol an array in an Error uses as a property name, and keeps the array's elements and its ordinary names", async () => {
		const named = Symbol(`array ${secret}`);
		const ordinary = Symbol("ordinary");
		const list = Object.assign(["first", "second"], { [named]: "value kept", [ordinary]: "control", label: "kept" });
		const shown = (copy: unknown) => {
			if (!(copy instanceof Error)) return "not an Error";
			const held: unknown = Reflect.get(copy, "list");
			if (!Array.isArray(held)) return "no array";
			return {
				elements: [...held],
				names: Object.getOwnPropertySymbols(held).map(symbol => [symbol.description, Reflect.get(held, symbol)]),
				label: Reflect.get(held, "label"),
				ordinaryKept: Reflect.get(held, ordinary) === "control",
				leaks: Bun.inspect(copy).includes(secret),
			};
		};
		const copies = await failureCopies(Object.assign(new Error("fixture failure"), { list }));
		expect({
			copies: copies.map(shown),
			// The instrument: the provider's error shows the secret, and the copy changed nothing in it.
			instrument: Bun.inspect(list).includes(secret) && Reflect.get(list, named) === "value kept",
		}).toEqual({
			copies: Array(2).fill({
				elements: ["first", "second"],
				names: [
					["array [STREAM_KEY]", "value kept"],
					["ordinary", "control"],
				],
				label: "kept",
				ordinaryKept: true,
				leaks: false,
			}),
			instrument: true,
		});
	});

	it("masks the source of a function an Error holds when the function's own toString hides it, and keeps a callback whose source holds no secret behind its own toString", async () => {
		const pin = "60381927465512";
		maskKey(pin, "STREAM_PIN_SOURCE");
		function hidden() {
			return "60381927465512";
		}
		hidden.toString = () => "function hidden() { [ordinary] }";
		// Control: an ordinary callback behind a toString of its own.
		const callback = () => "ordinary body";
		callback.toString = () => "ordinary text";
		const original = Object.assign(new Error("fixture failure"), { hidden, callback });
		const shown = (copy: unknown) => {
			if (!(copy instanceof Error)) return "not an Error";
			const source: unknown = Reflect.get(copy, "hidden");
			const text = typeof source === "function" ? Function.prototype.toString.call(source) : String(source);
			return {
				sourceMasked: typeof source === "string" && source.includes("[STREAM_PIN_SOURCE]"),
				leaks: text.includes(pin),
				callbackKept: Reflect.get(copy, "callback") === callback,
			};
		};
		const copies = await failureCopies(original);
		expect({
			copies: copies.map(shown),
			// The instrument: the function's own toString hides the secret its source holds.
			instrument: !String(hidden).includes(pin) && Function.prototype.toString.call(hidden).includes(pin),
		}).toEqual({
			copies: Array(2).fill({ sourceMasked: true, leaks: false, callbackKept: true }),
			instrument: true,
		});
	});

	it("keeps the message, class and stack of an error whose custom inspect function puts a secret together from parts, and prints the masked rendering for it; keeps the copy of an error whose custom inspect shows none", async () => {
		const parts = [secret.slice(0, 10), secret.slice(10)];
		const custom = Symbol.for("nodejs.util.inspect.custom");
		const joined = Object.assign(new Error("fixture failure"), { [custom]: () => parts.join("") });
		// Control: a class whose custom inspect function shows no secret.
		class Quiet extends Error {
			[custom]() {
				return "quiet error";
			}
		}
		const joinedCopies = await failureCopies(joined);
		const quietCopies = await failureCopies(new Quiet("fixture failure"));
		expect({
			joined: joinedCopies.map(copy => ({
				leaks: [Bun.inspect(copy), String(copy), JSON.stringify(copy)].some(text => text.includes(secret)),
				printsMasked: Bun.inspect(copy).includes("[STREAM_KEY]"),
				message: copy instanceof Error ? copy.message : "not an Error",
				stackKept: copy instanceof Error && copy.stack === joined.stack,
			})),
			quiet: quietCopies.map(copy => ({ classKept: copy instanceof Quiet, rendered: Bun.inspect(copy) })),
			// The instrument: the provider's error renders the secret, and each part of it holds none.
			instrument: Bun.inspect(joined).includes(secret) && !parts.includes(secret),
		}).toEqual({
			joined: Array(2).fill({ leaks: false, printsMasked: true, message: "fixture failure", stackKept: true }),
			quiet: Array(2).fill({ classKept: true, rendered: "quiet error" }),
			instrument: true,
		});
	});

	it("masks a secret percent-encoded in a stream's deltas when a delta cuts off one of its escapes (`%2` at its end), and passes an ordinary escape cut so as it came", async () => {
		const encoded = secret.replaceAll("-", "%2D");
		const cut = encoded.indexOf("%2D") + 2;
		const masked = await readStream([`before ${encoded.slice(0, cut)}`, `${encoded.slice(cut)} after`], true);
		const ordinary = await readStream(["before neutral%2", "0text after"], true);
		expect({
			deltas: masked.deltas,
			final: masked.final,
			leaks: [masked.deltas, masked.final, ...masked.partials].some(text => text.includes(secret.slice(0, 9))),
			ordinary: [ordinary.deltas, ordinary.final],
			// The instrument: the first delta ends in the cut escape.
			instrument: encoded.slice(0, cut).endsWith("%2"),
		}).toEqual({
			deltas: "before [STREAM_KEY] after",
			final: "before [STREAM_KEY] after",
			leaks: false,
			ordinary: ["before neutral%20text after", "before neutral%20text after"],
			instrument: true,
		});
	});

	/** End a stream with a message whose text blocks are `parts`, and read the final message's text joined. */
	async function finalText(parts: readonly string[]): Promise<string> {
		const output = new AssistantMessageEventStream();
		const result = output.result();
		output.push({ type: "done", reason: "stop", message: startedMessage(parts) });
		return joinedText(await result);
	}

	it("masks a secret written at mixed depths in the final message, in one text block and cut across two inside an escape, and passes an ordinary escape cut so as it came", async () => {
		const key = "mv%2Fstream é+fixture";
		// The key's own %2F as it came, the space, é and + each encoded at a depth of its own.
		const mixed = "mv%2Fstream%20%C3%25A9%252Bfixture";
		maskKey(key, "MV_STREAM");
		const split = mixed.indexOf("%20") + 2;
		expect({
			raw: await finalText([`before ${key.slice(0, 9)}`, `${key.slice(9)} after`]),
			oneBlock: await finalText([`before ${mixed} after`]),
			twoBlocks: await finalText([`before ${mixed.slice(0, split)}`, `${mixed.slice(split)} after`]),
			ordinary: await finalText(["before neutral%2", "0+id after"]),
		}).toEqual({
			raw: "before [MV_STREAM] after",
			oneBlock: "before [MV_STREAM] after",
			twoBlocks: "before [MV_STREAM] after",
			ordinary: "before neutral%20+id after",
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
				const request = new Request(server.url.href, { method: override ? "HEAD" : "GET" });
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

describe("a secret written at depths of its own, decoded, cut, or put together by a print", () => {
	/** A seeded stream of numbers in [0, 1): a row draws the same cases on each run. */
	function seeded(seed: number): () => number {
		let state = seed >>> 0;
		return () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = state;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	/** `c`'s UTF-8 bytes as escapes, each hex digit in a letter case drawn at random. */
	function escaped(c: string, draw: () => number): string {
		return [...Buffer.from(c, "utf8")]
			.map(byte => {
				const hex = byte.toString(16).padStart(2, "0");
				return `%${[...hex].map(digit => (draw() < 0.5 ? digit.toUpperCase() : digit.toLowerCase())).join("")}`;
			})
			.join("");
	}

	/**
	 * `value` written by `depth` layers, each of which writes each character of what the layer before wrote as itself,
	 * percent-encoded (`encodeShare` of them), or a space as `+`. Whether each layer reads back as the one before is kept.
	 */
	function perCharacter(value: string, depth: number, draw: () => number, encodeShare: number) {
		let current = value;
		let readsBack = true;
		const changedPerLayer: number[] = [];
		for (let layer = 0; layer < depth; layer++) {
			const pairs: [string, string][] = [];
			for (const c of current) {
				const r = draw();
				if (c === " " && r < 0.25) pairs.push([c, "+"]);
				else if (r < encodeShare) pairs.push([c, escaped(c, draw)]);
				else pairs.push([c, c]);
			}
			readsBack &&= pairs.map(([read]) => read).join("") === current;
			changedPerLayer.push(pairs.filter(([read, wrote]) => read !== wrote).length);
			current = pairs.map(([, wrote]) => wrote).join("");
		}
		return { encoded: current, readsBack, layers: changedPerLayer.length };
	}

	/** `count` cases of `value`, each written by 1 to `maxDepth` layers. */
	function drawCases(value: string, count: number, maxDepth: number, seed: number) {
		const draw = seeded(seed);
		return Array.from({ length: count }, () =>
			perCharacter(value, 1 + Math.floor(draw() * maxDepth), draw, 0.2 + draw() * 0.4),
		);
	}

	/** Fail a stream with `error` and give back what `result()` and a waiting reader get. */
	async function streamFailureCopies(error: unknown): Promise<unknown[]> {
		const output = new AssistantMessageEventStream();
		const result = output.result().then(
			() => undefined,
			(failure: unknown) => failure,
		);
		const reader = output[Symbol.asyncIterator]()
			.next()
			.then(
				() => undefined,
				(failure: unknown) => failure,
			);
		output.fail(error);
		return [await result, await reader];
	}

	/** The message of the copy maskedError gives for an Error whose message is `text`. */
	function maskedMessage(text: string): string {
		const copy = maskedError(new Error(text));
		return copy instanceof Error ? copy.message : "not an Error";
	}

	// A secret with an escape of its own (%2F, %41), a space, a +, /, =, and 2-, 3- and 4-byte characters.
	const deepSecret = "depth%2Fkey é+日😀 a/b=c%41";
	const deepOrdinary = "ordinary%2Ftext é+日😀 q/r=s%42";

	it("masks a secret written one character at a time at a depth of its own (1 to 5 layers of percent and form encoding, an escape's % and digits encoded again) in maskKeys, an error's copy and both stream readers (300 cases)", async () => {
		maskKey(deepSecret, "DEPTH_KEY");
		const drawn = drawCases(deepSecret, 300, 5, 1313);
		const leaks = drawn.filter(({ encoded }) => maskKeys(`pre ${encoded} post`) !== "pre [DEPTH_KEY] post");
		const copyLeaks = drawn.filter(({ encoded }) => maskedMessage(`pre ${encoded} post`) !== "pre [DEPTH_KEY] post");
		const streamed = await streamFailureCopies(new Error(`pre ${drawn[11].encoded} post`));
		expect({
			// The instrument: each case reads back layer by layer, differs from the secret, and many are deep.
			readsBack: drawn.every(item => item.readsBack),
			allChanged: drawn.every(item => item.encoded !== deepSecret),
			deep: drawn.filter(item => item.layers >= 3).length > 100,
			leaks: leaks.map(item => item.encoded).slice(0, 3),
			copyLeaks: copyLeaks.length,
			streamed: streamed.map(copy => (copy instanceof Error ? copy.message : "not an Error")),
		}).toEqual({
			readsBack: true,
			allChanged: true,
			deep: true,
			leaks: [],
			copyLeaks: 0,
			streamed: ["pre [DEPTH_KEY] post", "pre [DEPTH_KEY] post"],
		});
	});

	it("passes ordinary text written the same way as it came, and masks the secret as it came (control, 100 cases)", () => {
		maskKey(deepSecret, "DEPTH_KEY");
		const drawn = drawCases(deepOrdinary, 100, 5, 77);
		expect({
			changed: drawn.filter(({ encoded }) => maskKeys(`pre ${encoded} post`) !== `pre ${encoded} post`).length,
			raw: maskKeys(`pre ${deepSecret} post`),
		}).toEqual({ changed: 0, raw: "pre [DEPTH_KEY] post" });
	});

	it("masks a secret the server decoded: its own escape decoded (%2F as /), or its + read as a space; and the secret as it came (control)", () => {
		const own = "decoded%2Fkey 5b81d0c4";
		const plus = "decoded+plus/3c9a77e1";
		maskKey(own, "DECODED_OWN");
		maskKey(plus, "DECODED_PLUS");
		expect({
			ownDecoded: maskKeys(`refused ${decodeURIComponent(own)}`),
			plusFormDecoded: maskKeys(`refused ${new URLSearchParams(`t=${plus}`).get("t")}`),
			ownAsItCame: maskKeys(`refused ${own}`),
			plusAsItCame: maskKeys(`refused ${plus}`),
		}).toEqual({
			ownDecoded: "refused [DECODED_OWN]",
			plusFormDecoded: "refused [DECODED_PLUS]",
			ownAsItCame: "refused [DECODED_OWN]",
			plusAsItCame: "refused [DECODED_PLUS]",
		});
	});

	it("masks a secret whose UTF-8 bytes, + and own escape are each encoded at a depth of their own in an error's message, and passes ordinary text with escapes (control)", () => {
		const key = "split%2Fkey é+λ🦊z";
		maskKey(key, "SPLIT_KEY");
		// The key's own %2F as it came; the % and digit of the next escape encoded apart.
		const echo = "split%2Fkey%25%320%C3%25A9%252B%CE%BB%F0%9F%A6%8Az";
		const neutral = "ordinary+diagnostic%25suffix";
		expect({
			echo: maskedMessage(`before ${echo} after`),
			raw: maskedMessage(`before ${key} after`),
			neutral: maskedMessage(neutral),
		}).toEqual({ echo: "before [SPLIT_KEY] after", raw: "before [SPLIT_KEY] after", neutral });
	});

	it("masks a text within a bound on hostile input: 100 KB of %25 chains, of repeated escapes and of random % digits", () => {
		maskKey(deepSecret, "DEPTH_KEY");
		const draw = seeded(5);
		const alphabet = ["%", "2", "5", "3", "4", "1", "F", "f", "+", "a"];
		const texts = {
			chains: `%${"25".repeat(50_000)}41`,
			repeated: "%2525%2541%%32F+".repeat(6_000),
			random: Array.from({ length: 100_000 }, () => alphabet[Math.floor(draw() * alphabet.length)]).join(""),
		};
		const slow: string[] = [];
		for (const [name, text] of Object.entries(texts)) {
			const started = performance.now();
			maskKeys(text);
			if (performance.now() - started >= 30_000) slow.push(name);
		}
		expect(slow).toEqual([]);
	}, 200_000);

	it("masks a secret percent-encoded in a body when a chunk cuts off one of its escapes (`%2` at its end), and passes an ordinary escape cut so as it came", async () => {
		const key = `cut-body-${crypto.randomUUID()}`;
		maskKey(key, "CUT_BODY");
		const encoded = key.replaceAll("-", "%2D");
		const cut = encoded.indexOf("%2D") + 2;
		const read = async (first: string, rest: string): Promise<string[]> => {
			const chunks: string[] = [];
			await withPlain(
				(_request, response) => {
					response.writeHead(200, { "content-type": "text/plain" });
					response.write(first);
					// A real pause between the two writes: only it makes them reach the client as two chunks.
					setTimeout(() => response.end(rest), 50);
				},
				async port => {
					const response = await fetch(`http://127.0.0.1:${port}`);
					const reader = response.body!.getReader();
					for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
						chunks.push(Buffer.from(chunk.value).toString());
					}
				},
			);
			return chunks;
		};
		const masked = await read(`ordinary ${encoded.slice(0, cut)}`, `${encoded.slice(cut)} done`);
		const ordinary = await read("ordinary neutral%2", "0text done");
		expect({
			masked: masked.join(""),
			leaks: masked.some(chunk => chunk.includes("cut%2") || chunk.includes(encoded)),
			ordinary: ordinary.join(""),
			// The instrument: the first write ends in the cut escape.
			instrument: encoded.slice(0, cut).endsWith("%2"),
		}).toEqual({
			masked: "ordinary [CUT_BODY] done",
			leaks: false,
			ordinary: "ordinary neutral%20text done",
			instrument: true,
		});
	});

	it("masks a secret percent-encoded in a response header's name, and passes an ordinary name with an escape as it came", async () => {
		const key = `encoded-header-${crypto.randomUUID()}`;
		maskKey(key, "ENCODED_HEADER");
		const encoded = key.replaceAll("-", "%2D");
		await withPlain(
			(_request, response) => {
				response.writeHead(401, { "x-ordinary%2Dname": "ordinary", [`echo-${encoded}`]: "refused" });
				response.end("denied");
			},
			async port => {
				const response = await fetch(`http://127.0.0.1:${port}`);
				const names = Array.from(response.headers.keys());
				await response.text();
				expect({
					ordinary: response.headers.get("x-ordinary%2dname"),
					masked: names.includes("echo--encoded_header-"),
					leaks: names.some(name => name.includes("encoded%2dheader")),
				}).toEqual({ ordinary: "ordinary", masked: true, leaks: false });
			},
		);
	});

	/** The request-id each rejection cowork-fetch logs, for requests that send `sent` and get `echoes` back. */
	async function rejectedRequestIds(sent: string, echoes: readonly string[]) {
		const logged: unknown[] = [];
		const received: string[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message !== "cowork transport rejected") return;
			logged.push(((details ?? {}) as { headers?: Record<string, unknown> }).headers?.["request-id"]);
		});
		try {
			await withTls(
				(request, response) => {
					received.push(String(request.headers["x-api-key"]));
					const index = Number((request.url ?? "/0").slice(1));
					response.writeHead(401, { "request-id": echoes[index] ?? "none" });
					response.end("denied");
				},
				async (port, cert) => {
					for (const index of echoes.keys()) {
						const response = await withoutMasking(() => cowork(port, cert, `/${index}`, sent));
						await response.text();
					}
				},
			);
		} finally {
			spy.mockRestore();
		}
		return { logged, received };
	}

	// ASCII only: a header value carries no other character.
	const coworkSecret = "cw%2Fdepth key+x/y=z%7Eq5";
	const coworkOrdinary = "ord%2Finary id+x/y=w%7E";

	it("redacts in the Cowork log a sent value written one character at a time at a depth of its own (1 to 5 layers, 40 cases)", async () => {
		const drawn = drawCases(coworkSecret, 40, 5, 909);
		const { logged, received } = await rejectedRequestIds(
			coworkSecret,
			drawn.map(item => `req ${item.encoded} end`),
		);
		expect({
			readsBack: drawn.every(item => item.readsBack),
			received: received.length === 40 && received.every(value => value === coworkSecret),
			logged: logged.length,
			leaks: drawn.filter((_, index) => logged[index] !== "req [redacted] end").map(item => item.encoded),
		}).toEqual({ readsBack: true, received: true, logged: 40, leaks: [] });
	}, 90_000);

	it("logs ordinary request-ids written the same way as they came in the Cowork log (control, 20 cases)", async () => {
		const drawn = drawCases(coworkOrdinary, 20, 5, 31);
		const echoes = drawn.map(item => `req ${item.encoded} end`);
		expect((await rejectedRequestIds(coworkSecret, echoes)).logged).toEqual(echoes);
	}, 90_000);

	it("redacts in the Cowork log a sent value the server decoded (its own escape as the byte it writes), and one whose UTF-8 bytes are encoded at depths of their own; logs an ordinary request-id as it came (control)", async () => {
		const own = "cw%2Fdecoded{4d2e91b0}";
		const decoded = await rejectedRequestIds(own, [`req ${decodeURIComponent(own)} end`, "ordinary+id%25x"]);
		const latin = "cw%2Fheader é+mark";
		const deep = await rejectedRequestIds(latin, ["before cw%2Fheader+%C3%25A9%252Bmark after", latin]);
		// The instrument: the server got the value's UTF-8 bytes, which it reads as Latin-1 (é as Ã©).
		const asSent = Buffer.from(latin).toString("latin1");
		expect({ decoded: decoded.logged, deep: deep.logged, received: deep.received }).toEqual({
			decoded: ["req [redacted] end", "ordinary+id%25x"],
			deep: ["before [redacted] after", "[redacted]"],
			received: [asSent, asSent],
		});
	}, 60_000);

	const printedSecret = "printed-secret-41c9e07a";
	/** An error class whose toString puts the secret together from two parts that each hold none. */
	class Joining extends Error {
		code = "E_FIXTURE_CODE";
		parts = [printedSecret.slice(0, 9), printedSecret.slice(9)];
		override toString(): string {
			return `Joining: ${this.parts.join("")}`;
		}
	}
	/** An error of the same message, code and cause, of an ordinary class. */
	class Plain extends Error {
		code = "E_FIXTURE_CODE";
	}
	function thrownAtFixtureSite(plain: boolean): Error {
		const cause = { cause: { detail: "fixture-cause-fact" } };
		return plain ? new Plain("fixture failure message", cause) : new Joining("fixture failure message", cause);
	}
	/** What a reader can read from `copy`: whether a print shows the secret, and its message, code, cause and stack. */
	function facts(copy: unknown, plain: boolean) {
		const prints: string[] = [];
		for (const print of [() => Bun.inspect(copy, { depth: 10 }), () => String(copy), () => JSON.stringify(copy)]) {
			try {
				prints.push(String(print()));
			} catch {
				prints.push("<throws>");
			}
		}
		const error = copy instanceof Error ? copy : undefined;
		return {
			leaks: prints.some(text => text.includes(printedSecret)),
			message: error?.message,
			code: Reflect.get(error ?? {}, "code"),
			cause: JSON.stringify(error?.cause ?? null).includes("fixture-cause-fact"),
			stack: (error?.stack ?? "").includes("thrownAtFixtureSite"),
			classKept: plain ? copy instanceof Plain : copy instanceof Joining,
		};
	}

	for (const plain of [false, true]) {
		it(
			plain
				? "keeps the message, code, cause, stack and class of an ordinary error in its copy (control)"
				: "shows no secret in any print of an error whose class's toString puts one together from parts, and keeps its message, code, cause, stack and class",
			async () => {
				maskKey(printedSecret, "PRINTED_KEY");
				const copies = [
					maskedError(thrownAtFixtureSite(plain)),
					...(await streamFailureCopies(thrownAtFixtureSite(plain))),
				];
				expect({
					copies: copies.map(copy => facts(copy, plain)),
					// The instrument: the error's own print shows the secret.
					instrument: String(thrownAtFixtureSite(plain)).includes(printedSecret),
				}).toEqual({
					copies: Array(3).fill({
						leaks: false,
						message: "fixture failure message",
						code: "E_FIXTURE_CODE",
						cause: true,
						stack: true,
						classKept: true,
					}),
					instrument: !plain,
				});
			},
		);
	}

	const customInspect = Symbol.for("nodejs.util.inspect.custom");
	const inspectParts = ["joined-print", "-credential-7f3a"];
	/** A provider error whose custom inspect function shows its preview, put together from parts. */
	class ProviderError extends Error {
		readonly code = "RETRY_QUOTA";
		constructor(
			readonly preview: string[],
			cause: Error,
		) {
			super("quota response was rejected", { cause });
		}
		[customInspect](): string {
			return `provider preview ${this.preview.join("")}`;
		}
	}

	for (const clean of [true, false]) {
		it(
			clean
				? "keeps the class, message, code, cause and stack of an error whose custom inspect shows no secret (control)"
				: "prints the masked rendering for an error whose class's custom inspect puts a secret together, and keeps its class, message, code, cause and stack",
			() => {
				const joined = inspectParts.join("");
				maskKey(joined, "INSPECT_KEY");
				const original = new ProviderError(
					clean ? ["clean", " diagnostics"] : inspectParts,
					new Error("origin status 429"),
				);
				const shown = maskedError(original);
				const error = shown instanceof ProviderError ? shown : undefined;
				expect({
					classKept: error !== undefined,
					message: error?.message,
					code: error?.code,
					cause: error?.cause instanceof Error ? error.cause.message : undefined,
					stack: error?.stack === original.stack,
					leaks: Bun.inspect(shown).includes(joined),
					masked: Bun.inspect(shown).includes("[INSPECT_KEY]"),
					// The instrument: the error's own print shows the secret.
					instrument: Bun.inspect(original).includes(joined),
				}).toEqual({
					classKept: true,
					message: "quota response was rejected",
					code: "RETRY_QUOTA",
					cause: "origin status 429",
					stack: true,
					leaks: false,
					masked: !clean,
					instrument: !clean,
				});
			},
		);
	}

	for (const stateful of [true, false]) {
		it(
			stateful
				? "gives every later print of an error's copy the masked text its first print gave, when the error's custom inspect shows a secret only on a later call"
				: "prints an ordinary error's copy the same each time (control)",
			() => {
				const joined = inspectParts.join("");
				maskKey(joined, "INSPECT_KEY");
				let calls = 0;
				const original = stateful
					? Object.assign(new Error("broken"), {
							[customInspect]: () => (++calls === 1 ? "initial inspection" : inspectParts.join("")),
						})
					: new Error("broken");
				const shown = maskedError(original);
				const printed = [Bun.inspect(shown), Bun.inspect(shown), String(shown), String(shown)];
				expect({
					leaks: printed.some(text => text.includes(joined)),
					same: printed[0] === printed[1] && printed[2] === printed[3],
					message: printed[2].includes("broken"),
				}).toEqual({ leaks: false, same: true, message: true });
			},
		);
	}

	for (const sparse of [true, false]) {
		it(
			sparse
				? "keeps an array's length and its trailing holes in an error's copy"
				: "keeps a dense array's elements and length in an error's copy (control)",
			() => {
				const value: number[] = sparse ? [17] : [17, 18];
				if (sparse) value.length = 4;
				const shown = maskedError(new Error("broken", { cause: value }));
				const cause: unknown = shown instanceof Error ? shown.cause : undefined;
				expect(
					Array.isArray(cause) ? { length: cause.length, lastHeld: 3 in cause, first: cause[0] } : "not an array",
				).toEqual(sparse ? { length: 4, lastHeld: false, first: 17 } : { length: 2, lastHeld: false, first: 17 });
			},
		);
	}

	it("masks a string name and a symbol name on one array in an error's copy, and keeps the array's element and an ordinary symbol's value (control in the same array)", () => {
		const arrayKey = "fixture-array-secret-name";
		maskKey(arrayKey, "ARRAY_KEY");
		const ordinary = Symbol("ordinary");
		const value = Object.assign([17], { [arrayKey]: 19, [Symbol(arrayKey)]: 23, [ordinary]: 29 });
		const shown = maskedError(new Error("broken", { cause: value }));
		const cause: unknown = shown instanceof Error ? shown.cause : undefined;
		const properties =
			cause && typeof cause === "object"
				? Reflect.ownKeys(cause).map(name => [String(name), Reflect.get(cause, name)])
				: [];
		expect({
			element: Array.isArray(cause) ? cause[0] : undefined,
			stringName: properties.some(([name, held]) => name === "[ARRAY_KEY]" && held === 19),
			symbolName: properties.some(([name, held]) => name === "Symbol([ARRAY_KEY])" && held === 23),
			ordinary: properties.some(([name, held]) => name === "Symbol(ordinary)" && held === 29),
			leaks: properties.some(([name]) => String(name).includes(arrayKey)),
		}).toEqual({ element: 17, stringName: true, symbolName: true, ordinary: true, leaks: false });
	});
});
