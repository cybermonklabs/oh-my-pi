/**
 * C9 at the composed head (note §8.2, `ApiKeyCommandError` rows): the fork's resolver throws
 * `ApiKeyCommandError` when a `!command` key produces nothing, and a call's credential source can
 * now meet it inside a send. The failure is marked: no provider-layer resend follows it, and the
 * final message keeps `Transient` and the error text, so turn recovery retries it under its own
 * cap. The message carries `credentialUnavailable`, which marks the turn restorable, only when no
 * physical send of the call went out.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type AssistantMessage, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { Context, DispatchHold, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	GetChatMessageResponseSchema,
	GetUserJwtResponseSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { bedrockHappyPathFrames } from "../../ai/test/helpers/bedrock-stream";
import { isApiKeyCommandFailureMessage } from "../src/config/api-key-resolver";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache, invalidateAllCommandConfigs } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import type { SessionEntry } from "../src/session/session-entries";
import { hasRestorableTurn } from "../src/session/exit-diagnostics";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	sentCredential,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

let dir: string;
let source: KeySource;
let clocks: FakeClocks;
let storage: AuthStorage;
let registry: ModelRegistry;

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-command-failure-"));
	source = keySource(dir);
	clocks = useFakeClocks();
	vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	storage = await AuthStorage.create(":memory:");
});

afterEach(() => {
	vi.restoreAllMocks();
	clearConfigValueCache();
	storage.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

async function configured(provider: string, api: string, baseUrl: string, limited: boolean): Promise<Model> {
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(
		modelsPath,
		JSON.stringify({
			providers: {
				[provider]: {
					api,
					baseUrl,
					apiKey: `!${source.command}`,
					...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
					models: [{ id: "fixture-model", name: "Fixture model" }],
				},
			},
		}),
	);
	registry = new ModelRegistry(storage, modelsPath);
	const model = registry.find(provider, "fixture-model");
	if (!model) throw new Error(`Expected the configured model: ${JSON.stringify(registry.getError())}`);
	return model;
}

/**
 * The key's output is past the limit, and the command's next run fails. Another call's 401 dropped
 * the cached output (`invalidateAllCommandConfigs`), so no earlier output is left to serve, and the
 * turn's resolver throws `ApiKeyCommandError`.
 */
function failNextRun(): void {
	source.emit("FAIL");
	invalidateAllCommandConfigs();
	clocks.monotonicMs += 3_000;
	clocks.wallMs += 3_000;
}

/** What turn recovery and exit diagnostics read from the final message. */
function recovery(message: AssistantMessage) {
	const entry = {
		type: "message",
		id: "failed-turn",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message,
	} satisfies SessionEntry;
	return {
		stopReason: message.stopReason,
		marked: AIError.is(message.errorId ?? 0, AIError.Flag.CredentialPreparation),
		retried: AIError.retriable(AIError.classifyMessage(message)),
		keyCommandCap: isApiKeyCommandFailureMessage(message.errorMessage),
		credentialUnavailable: message.credentialUnavailable,
		restorable: hasRestorableTurn([entry]),
	};
}

/** A dispatch hold with a probe: `park(ask)` names the asks that wait one event-loop turn, running `whileParked` meanwhile. */
function scriptedHold(script: { closeOn?: number; parkOn?: number; whileParked?: () => void }): DispatchHold {
	let asks = 0;
	let closed = false;
	const hold: DispatchHold = () => {
		const ask = ++asks;
		if (ask === script.closeOn) {
			closed = true;
			return undefined;
		}
		if (!closed && ask !== script.parkOn) return undefined;
		return (async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			script.whileParked?.();
			closed = false;
		})();
	};
	hold.isClosed = () => closed;
	return hold;
}

function devinFrame(): Response {
	const payload = toBinary(
		GetChatMessageResponseSchema,
		create(GetChatMessageResponseSchema, { deltaText: "ok", stopReason: StopReason.STOP_PATTERN }),
	);
	const frame = new Uint8Array(5 + payload.length);
	new DataView(frame.buffer).setUint32(1, payload.length, false);
	frame.set(payload, 5);
	return new Response(frame);
}

function converseStream(): Response {
	const frames = bedrockHappyPathFrames();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) controller.enqueue(frame);
				controller.close();
			},
		}),
		{ headers: { "content-type": "application/vnd.amazon.eventstream" } },
	);
}

describe("C9 at the composed head: ApiKeyCommandError raised by the fork's resolver in a source's resolution", () => {
	for (const limited of [true, false]) {
		test(
			limited
				? "(i) on a later send: the call fails with no provider-layer resend; the message keeps Transient and the key-command text, and carries no credentialUnavailable"
				: "(i) control without apiKeyMaxAgeSeconds: the later send carries the first key and the call completes",
			async () => {
				const model = await configured(
					"key-provider",
					"openai-completions",
					"https://provider.example/v1",
					limited,
				);
				const sent: string[] = [];
				const fetch: FetchImpl = async (input, init) => {
					sent.push(sentCredential(input, init));
					if (sent.length > 1) return okChatCompletionStream();
					failNextRun();
					return Response.json(
						{ error: { message: "Too many requests" } },
						{ status: 429, headers: { "retry-after": "0" } },
					);
				};

				const result = await streamSimple(model, context, { apiKey: registry.turnResolver(model), fetch }).result();

				if (!limited) {
					expect(sent).toEqual([source.token(1), source.token(1)]);
					expect(result.stopReason).toBe("stop");
					expect(source.runs()).toBe(1);
					return;
				}
				expect(sent).toEqual([source.token(1)]);
				expect(recovery(result)).toEqual({
					stopReason: "error",
					marked: true,
					retried: true,
					keyCommandCap: true,
					credentialUnavailable: undefined,
					restorable: false,
				});
				expect(AIError.is(result.errorId ?? 0, AIError.Flag.Transient)).toBe(true);
			},
		);
	}

	for (const limited of [true, false]) {
		test(
			limited
				? "(ii) on a held first send of a fetchAuthorizedAtWire stack (Devin, parked at T) before any send: the message also carries credentialUnavailable and the turn is restorable"
				: "(ii) control without apiKeyMaxAgeSeconds: the parked chat goes as built and the call completes",
			async () => {
				const model = buildModel({
					id: "devin-fixture",
					name: "Devin fixture",
					api: "devin-agent",
					provider: "devin",
					baseUrl: "https://devin.example",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 64_000,
				});
				// The turn's resolver of a models.yml provider, sent as Devin's key.
				const keyed = await configured(
					"key-provider",
					"openai-completions",
					"https://provider.example/v1",
					limited,
				);
				const userJwt = [
					"eyJhbGciOiJub25lIn0",
					Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url"),
					"sig",
				].join(".");
				const sent: string[] = [];
				const fetch: FetchImpl = async input => {
					const url = String(input);
					sent.push(url.slice(url.lastIndexOf("/") + 1));
					if (url.includes("GetUserJwt")) {
						return new Response(
							toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt })),
						);
					}
					return devinFrame();
				};
				// Ask 1 is the chokepoint, ask 2 the chat's transport barrier.
				const hold = scriptedHold({ parkOn: 2, whileParked: failNextRun });

				const result = await streamSimple(model, context, {
					apiKey: registry.turnResolver(keyed),
					beforeDispatch: hold,
					fetch,
				}).result();

				if (!limited) {
					expect(sent).toEqual(["GetUserJwt", "GetChatMessage"]);
					expect(result.stopReason).toBe("stop");
					expect(source.runs()).toBe(1);
					return;
				}
				expect(sent).toEqual(["GetUserJwt"]);
				expect(recovery(result)).toEqual({
					stopReason: "error",
					marked: true,
					retried: true,
					keyCommandCap: true,
					credentialUnavailable: true,
					restorable: true,
				});
			},
		);
	}

	for (const limited of [true, false]) {
		test(
			limited
				? "(iii) on Bedrock bearer, not under the S rule, on a round after a closed gate before any send: the message carries credentialUnavailable"
				: "(iii) control without apiKeyMaxAgeSeconds: the repeated round goes as built and the call completes",
			async () => {
				const model = await configured(
					"bedrock-bearer",
					"bedrock-converse-stream",
					"https://bedrock.example",
					limited,
				);
				const sent: string[] = [];
				const fetch: FetchImpl = async (input, init) => {
					sent.push(sentCredential(input, init));
					return converseStream();
				};
				// Ask 1 is the chokepoint; ask 2, T's first round, closes the gate behind it, so the round goes
				// back to wait (ask 3) and its entry runs a second time.
				const hold = scriptedHold({ closeOn: 2, whileParked: failNextRun });

				const result = await streamSimple(model, context, {
					apiKey: registry.turnResolver(model),
					beforeDispatch: hold,
					providerOptions: { region: "us-east-1" },
					fetch,
				}).result();

				if (!limited) {
					expect(sent).toEqual([source.token(1)]);
					expect(result.stopReason).toBe("stop");
					expect(source.runs()).toBe(1);
					return;
				}
				expect(sent).toEqual([]);
				expect(recovery(result)).toEqual({
					stopReason: "error",
					marked: true,
					retried: true,
					keyCommandCap: true,
					credentialUnavailable: true,
					restorable: true,
				});
			},
		);
	}
});
