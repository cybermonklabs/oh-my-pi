import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as http2 from "node:http2";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import {
	AgentServerMessageSchema,
	ConversationStateStructureSchema,
	InteractionUpdateSchema,
	TextDeltaUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { keySource, useFakeClocks } from "./helpers/command-key";

function frame(data: Uint8Array): Buffer {
	const bytes = Buffer.alloc(5 + data.length);
	bytes.writeUInt32BE(data.length, 1);
	bytes.set(data, 5);
	return bytes;
}

function text(value: string): Buffer {
	return frame(
		toBinary(
			AgentServerMessageSchema,
			create(AgentServerMessageSchema, {
				message: {
					case: "interactionUpdate",
					value: create(InteractionUpdateSchema, {
						message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text: value }) },
					}),
				},
			}),
		),
	);
}

afterEach(() => {
	vi.restoreAllMocks();
	clearConfigValueCache();
});

test("Cursor checkpoint retry sends the new command key after the first stream lasts 3 s", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-cursor-"));
	const source = keySource(dir);
	const clocks = useFakeClocks();
	const storage = await AuthStorage.create(":memory:");
	const sessions = new Set<http2.Http2Session>();
	const sent: string[] = [];
	const server = http2.createServer();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	server.on("stream", (request: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
		sent.push(String(headers.authorization ?? "").replace(/^Bearer /, ""));
		let handled = false;
		request.on("data", () => {
			if (handled) return;
			handled = true;
			request.respond({ ":status": 200, "content-type": "application/connect+proto" });
			if (sent.length === 1) {
				clocks.monotonicMs += 3_000;
				clocks.wallMs += 3_000;
				source.emit(source.token(2));
				const checkpoint = frame(
					toBinary(
						AgentServerMessageSchema,
						create(AgentServerMessageSchema, {
							message: {
								case: "conversationCheckpointUpdate",
								value: create(ConversationStateStructureSchema, {
									rootPromptMessagesJson: [Uint8Array.of(1)],
									turns: [Uint8Array.of(2)],
								}),
							},
						}),
					),
				);
				request.end(Buffer.concat([text("before"), checkpoint]));
				return;
			}
			const end = frame(
				toBinary(
					AgentServerMessageSchema,
					create(AgentServerMessageSchema, {
						message: {
							case: "interactionUpdate",
							value: create(InteractionUpdateSchema, {
								message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
							}),
						},
					}),
				),
			);
			request.end(Buffer.concat([text(" after"), end]));
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected HTTP/2 listener");
	try {
		const modelsPath = path.join(dir, "models.json");
		// The key comes from a configured provider; the Cursor wire model is a fixture pointed at the stub.
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"loop-provider": {
						api: "openai-completions",
						baseUrl: "https://provider.example/v1",
						apiKey: `!${source.command}`,
						apiKeyMaxAgeSeconds: 2,
						models: [{ id: "loop-model", name: "Loop model" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(storage, modelsPath);
		const model = buildModel({
			id: "cursor-loop",
			name: "Cursor loop",
			api: "cursor-agent",
			provider: "cursor",
			baseUrl: `http://127.0.0.1:${address.port}`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1,
			maxTokens: 1,
		});
		const result = await streamSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{
				apiKey: registry.resolver("loop-provider"),
				providerRetryWait: async () => {},
			},
		).result();
		expect(sent).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "before after" })]);
	} finally {
		for (const session of sessions) session.destroy();
		server.close();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
