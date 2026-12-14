/**
 * B6 at the composed head (note §8.2): a request that carries no credential
 * preparation list, as every request without `apiKeyMaxAgeSeconds` does, keeps
 * the fork transport's debug order exactly. Its request dump is written as
 * built, before the dispatch holds, so a request a hold refuses still leaves
 * one; a Devin chat's dump is the bytes the fork writes; and debug, hold, wire
 * authorization and send run in that order. These cases pass on the fork as
 * they are.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	GetChatMessageResponseSchema,
	GetUserJwtResponseSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { stream } from "../src/stream";
import type { DispatchHold, FetchImpl, Model, ModelSpec } from "../src/types";
import * as requestDebug from "../src/utils/request-debug";
import { fetchAuthorizedAtWire, transportFetch } from "../src/utils/transport-fetch";
import { removeWithRetries } from "../../utils/src/temp";

let previousDebugFlag: string | undefined;
let previousCwd: string;
let tempDir: string;

beforeEach(async () => {
	previousDebugFlag = Bun.env.PI_REQ_DEBUG;
	previousCwd = process.cwd();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "transport-debug-order-"));
	process.chdir(tempDir);
	Bun.env.PI_REQ_DEBUG = "1";
});

afterEach(async () => {
	vi.restoreAllMocks();
	process.chdir(previousCwd);
	if (previousDebugFlag === undefined) delete Bun.env.PI_REQ_DEBUG;
	else Bun.env.PI_REQ_DEBUG = previousDebugFlag;
	await removeWithRetries(tempDir);
});

function completionsModel(provider: string): Model {
	return buildModel({
		id: `${provider}-model`,
		name: "Debug order model",
		api: "openai-completions",
		provider,
		baseUrl: "https://provider.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec);
}

/** Each request dump `PI_REQ_DEBUG` wrote, by file name, as the bytes on disk. */
async function dumpFiles(): Promise<Map<string, string>> {
	const names = (await fs.readdir(tempDir)).filter(name => /^rr-session-\d+\.json$/.test(name));
	const files = new Map<string, string>();
	for (const name of names) files.set(name, await fs.readFile(path.join(tempDir, name), "utf8"));
	return files;
}

const CHAT_URL = "https://devin.example/exa.api_server_pb.ApiServerService/GetChatMessage";

/** The chat request dump the fork writes for the request below, with its per-process id. */
function forkChatDump(id: number): string {
	return `{
  "id": ${id},
  "protocol": "http",
  "method": "POST",
  "url": "${CHAT_URL}",
  "headers": {
    "accept-encoding": "identity",
    "connect-accept-encoding": "gzip",
    "connect-protocol-version": "1",
    "content-type": "application/connect+proto",
    "user-agent": "connect-go/1.18.1 (go1.26.3)"
  }
}
`;
}

describe("B6 at the composed head: a request with no preparation list keeps the fork's debug order", () => {
	it("(i) a held request whose hold rejects still writes its pre-hold request dump, and nothing is sent", async () => {
		const sent: string[] = [];
		const base: FetchImpl = async input => {
			sent.push(String(input));
			return new Response("answered");
		};
		const hold: DispatchHold = () => Promise.reject(new Error("held off by the caller"));
		const fetch = transportFetch(completionsModel("test-b6-held-dump"), base, hold);

		const outcome = await fetch("https://provider.test/v1/chat/completions", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer caller-secret" },
			body: JSON.stringify({ model: "m", stream: true }),
		}).then(
			() => "sent",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		expect(outcome).toBe("held off by the caller");
		expect(sent).toEqual([]);
		const dumps = [...(await dumpFiles()).values()].map(text => {
			const { id: _id, ...dump } = JSON.parse(text) as Record<string, unknown>;
			return dump;
		});
		expect(dumps).toEqual([
			{
				protocol: "http",
				method: "POST",
				url: "https://provider.test/v1/chat/completions",
				headers: {
					authorization: "[redacted]",
					"content-type": "application/json",
					"user-agent": expect.stringMatching(/\S/),
				},
				body: { model: "m", stream: true },
			},
		]);
	});

	it("(ii) a Devin chat request's dump is byte for byte the one the fork writes", async () => {
		const model = buildModel({
			id: "devin-dump-fixture",
			name: "Devin dump fixture",
			api: "devin-agent",
			provider: "devin",
			baseUrl: "https://devin.example",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		});
		const userJwt = [
			"eyJhbGciOiJub25lIn0",
			Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url"),
			"sig",
		].join(".");
		const edge: FetchImpl = async input => {
			if (String(input).includes("GetUserJwt")) {
				return new Response(toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt })));
			}
			const payload = toBinary(
				GetChatMessageResponseSchema,
				create(GetChatMessageResponseSchema, { deltaText: "ok", stopReason: StopReason.STOP_PATTERN }),
			);
			const frame = new Uint8Array(5 + payload.length);
			new DataView(frame.buffer).setUint32(1, payload.length, false);
			frame.set(payload, 5);
			return new Response(frame);
		};

		const result = await stream(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: ["devin", "fixture", "key"].join("-"), fetch: edge, sessionId: "dump-session" },
		).result();

		expect(result.stopReason).toBe("stop");
		const chat = [...(await dumpFiles())].filter(([, text]) => text.includes(CHAT_URL));
		expect(chat).toHaveLength(1);
		const [[name, text]] = chat;
		expect(text).toBe(forkChatDump(Number(/^rr-session-(\d+)\.json$/.exec(name)![1])));
	});

	it("(iii) debug, hold, wire authorization and send run in the fork's order", async () => {
		const steps: string[] = [];
		const debugSession = requestDebug.createFetchRequestDebugSession;
		spyOn(requestDebug, "createFetchRequestDebugSession").mockImplementation(async (input, init) => {
			steps.push("debug");
			return debugSession(input, init);
		});
		const hold: DispatchHold = async () => {
			steps.push("hold");
		};
		const base: FetchImpl = async () => {
			steps.push("send");
			return new Response("answered");
		};
		const fetch = transportFetch(completionsModel("test-b6-order"), base, hold);

		const response = await fetchAuthorizedAtWire(
			fetch,
			"https://provider.test/v1/chat/completions",
			{ method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
			async init => {
				steps.push("authorize");
				return { ...init, headers: { ...(init.headers as Record<string, string>), authorization: "Bearer wire" } };
			},
		);

		expect(await response.text()).toBe("answered");
		expect(steps).toEqual(["debug", "hold", "authorize", "send"]);
	});
});
