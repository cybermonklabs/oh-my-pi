import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { streamSimple } from "@oh-my-pi/pi-ai";
import type { Context, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { endpoint, send, textEvents } from "../../ai/test/fixtures/openai-responses-server";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, useFakeClocks } from "./helpers/command-key";

const cases = [
	["whitespace-tool-call recovery", "whitespace", true],
	["connection-limit recovery", "connection-limit", true],
	["native-turn-lane recovery", "native-lane", true],
	["previous-response-not-found recovery", "previous-response", true],
	["failed-stream reopen", "closed", true],
	["reopen without apiKeyMaxAgeSeconds", "closed", false],
] as const;

describe("command-key age across Codex WebSocket reopens", () => {
	let dir: string;
	let clocks: FakeClocks;
	let source: KeySource;
	let storage: AuthStorage;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-codex-websocket-"));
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

	async function configured(baseUrl: string, limited: boolean): Promise<{ registry: ModelRegistry; model: Model }> {
		const modelsPath = path.join(dir, "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"codex-command": {
						api: "openai-codex-responses",
						baseUrl,
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						models: [{ id: "codex-command-model", name: "Codex command model" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("codex-command", "codex-command-model");
		if (!model) throw new Error(`Expected configured Codex model: ${JSON.stringify(registry.getError())}`);
		return { registry, model };
	}

	for (const [name, failure, limited] of cases) {
		const title = limited
			? `Codex WebSocket ${name} sends the new command key after its first stream lasts 3 s`
			: "Codex WebSocket reopen without apiKeyMaxAgeSeconds retains its cached command key after 3 s";
		test(title, async () => {
			const chained = failure === "native-lane" || failure === "previous-response";
			const failedRequest = chained ? 2 : 1;
			const wire = endpoint((socket, _body, index) => {
				if (chained && index === 1) {
					send(socket, textEvents("seed", "resp_seed"));
					return;
				}
				if (index !== failedRequest) {
					send(socket, textEvents("ok", "resp_recovered"));
					return;
				}

				clocks.monotonicMs += 3_000;
				clocks.wallMs += 3_000;
				source.emit(source.token(2));
				switch (failure) {
					case "whitespace":
						send(socket, [
							{
								type: "response.output_item.added",
								output_index: 0,
								item: { type: "function_call", id: "fc_ws", call_id: "call_ws", name: "todo", arguments: "" },
							},
						]);
						for (let sequence = 1; sequence <= 300; sequence++) {
							send(socket, [
								{
									type: "response.function_call_arguments.delta",
									delta: sequence % 2 === 0 ? " ".repeat(64) : "\t",
									item_id: "fc_ws",
									output_index: 0,
									sequence_number: sequence,
								},
							]);
						}
						return;
					case "connection-limit":
						send(socket, [
							{
								type: "error",
								code: "websocket_connection_limit_reached",
								message: "connection limit reached",
							},
						]);
						return;
					case "native-lane":
					case "previous-response":
						send(socket, [
							{ type: "response.metadata", headers: { "x-codex-turn-state": "retry-turn-state" } },
							{
								type: "error",
								code:
									failure === "native-lane"
										? "unsupported_native_inflight_message"
										: "previous_response_not_found",
								message:
									failure === "native-lane"
										? "The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead."
										: "Previous response with id 'resp_seed' not found.",
							},
						]);
						return;
					case "closed":
						socket.close(1000, "stream interrupted");
				}
			});
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const { registry, model } = await configured(wire.server.url.origin, limited);
				const options = {
					apiKey: registry.resolver(model),
					preferWebsockets: true,
					sessionId: "command-key-codex-websocket",
					providerSessionState,
				};
				let context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
				if (chained) {
					const seed = await streamSimple(model, context, options).result();
					expect(seed.stopReason).toBe("stop");
					context = {
						messages: [
							...context.messages,
							seed,
							{ role: "user", content: "continue", timestamp: clocks.wallMs },
						],
					};
				}
				const result = await streamSimple(model, context, options).result();

				expect(wire.upgrades.map(upgrade => upgrade.headers.get("authorization"))).toEqual(
					[1, limited ? 2 : 1].map(n => `Bearer ${source.token(n)}`),
				);
				expect(source.runs()).toBe(limited ? 2 : 1);
				expect(wire.httpRequests).toHaveLength(0);
				expect(wire.requests.map(request => request.connection)).toEqual(chained ? [1, 1, 2] : [1, 2]);
				expect(result.stopReason).toBe("stop");
				expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "ok" })]);
				if (chained) {
					expect(wire.requests[1]?.body.previous_response_id).toBe("resp_seed");
					expect(wire.requests[2]?.body.previous_response_id).toBeUndefined();
					const metadata = wire.requests[2]?.body.client_metadata;
					if (failure === "native-lane") expect(metadata).not.toHaveProperty("x-codex-turn-state");
					else expect(metadata).toHaveProperty("x-codex-turn-state", "retry-turn-state");
				}
			} finally {
				for (const state of providerSessionState.values()) state.close();
				await wire.server.stop(true);
			}
		});
	}

	test("Codex WebSocket handshake retry after a non-fatal handshake failure sends the new command key once the key aged 3 s, and the first key without apiKeyMaxAgeSeconds", async () => {
		const realWebSocket = globalThis.WebSocket;
		for (const limited of [true, false]) {
			if (!limited) {
				clearConfigValueCache();
				source = keySource(dir, "control");
			}
			const handshakes: string[] = [];
			/**
			 * The WebSocket seam: the first handshake opens, but reading its response headers fails, so the
			 * connection retires it as a protocol failure that matches none of the fatal patterns and the
			 * initial loop opens a new handshake. The key ages while that first handshake is processed.
			 */
			class HandshakeSocket {
				static readonly CONNECTING = 0;
				static readonly OPEN = 1;
				static readonly CLOSING = 2;
				static readonly CLOSED = 3;
				readyState = HandshakeSocket.CONNECTING;
				binaryType = "blob";
				onopen: ((event: Event) => void) | null = null;
				onmessage: ((event: MessageEvent) => void) | null = null;
				onerror: ((event: Event) => void) | null = null;
				onclose: ((event: Event) => void) | null = null;

				constructor(_url: string, options?: { headers?: Record<string, string> }) {
					handshakes.push(options?.headers?.authorization ?? "");
					const failing = handshakes.length === 1;
					// Opens on a later turn of the event loop, as a real handshake does.
					setTimeout(() => {
						this.readyState = HandshakeSocket.OPEN;
						const open = new Event("open");
						if (failing) {
							Object.defineProperty(open, "responseHeaders", {
								get: () => {
									clocks.monotonicMs += 3_000;
									clocks.wallMs += 3_000;
									source.emit(source.token(2));
									throw new Error("handshake response headers unreadable");
								},
							});
						}
						this.onopen?.(open);
					}, 0);
				}

				send(data: string): void {
					const frame: unknown = JSON.parse(data);
					if (
						typeof frame !== "object" ||
						frame === null ||
						!("type" in frame) ||
						frame.type !== "response.create"
					) {
						return;
					}
					setTimeout(() => {
						for (const event of textEvents("ok", "resp_handshake_retry")) {
							this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
						}
					}, 0);
				}

				close(): void {
					this.readyState = HandshakeSocket.CLOSED;
				}

				ping(): void {}
			}
			Object.defineProperty(globalThis, "WebSocket", { value: HandshakeSocket, configurable: true, writable: true });
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const { registry, model } = await configured("https://codex.example/backend-api", limited);
				const result = await streamSimple(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
					{
						apiKey: registry.resolver(model),
						preferWebsockets: true,
						sessionId: `command-key-codex-handshake-${limited}`,
						providerSessionState,
					},
				).result();

				expect(handshakes).toEqual([1, limited ? 2 : 1].map(n => `Bearer ${source.token(n)}`));
				expect(source.runs()).toBe(limited ? 2 : 1);
				expect(result.stopReason).toBe("stop");
				expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "ok" })]);
			} finally {
				for (const state of providerSessionState.values()) state.close();
				Object.defineProperty(globalThis, "WebSocket", {
					value: realWebSocket,
					configurable: true,
					writable: true,
				});
			}
		}
	});
});
