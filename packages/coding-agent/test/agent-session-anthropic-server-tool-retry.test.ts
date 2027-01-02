// An Anthropic stream that breaks after a server-tool block the turn leaves out (a code execution): the server ran
// the tool, so neither the adapter, the session's automatic retry, nor the image-source fallback may send the request
// again.
import { afterAll, beforeAll, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { claudeUsageProvider } from "@oh-my-pi/pi-ai/usage/claude";
import { ImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import { wrapStreamFnWithBlobUrlFallback } from "@oh-my-pi/pi-coding-agent/blob-broker/stream-fallback";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TempDir } from "@oh-my-pi/pi-utils";
import { bundled, recordEvents, SONNET, sel } from "./helpers/retry-fallback-harness";

const frame = (event: { type: string; [key: string]: unknown }) =>
	`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const opened = frame({
	type: "message_start",
	message: {
		id: "msg_test",
		type: "message",
		role: "assistant",
		model: "claude-sonnet-4-5",
		content: [],
		usage: { input_tokens: 1, output_tokens: 0 },
	},
});
const answered = [
	opened,
	frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
	frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "again" } }),
	frame({ type: "content_block_stop", index: 0 }),
	frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
	frame({ type: "message_stop" }),
].join("");
const overload = frame({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
const codeCall = [
	frame({
		type: "content_block_start",
		index: 0,
		content_block: { type: "server_tool_use", id: "srvtoolu_code", name: "bash_code_execution", input: {} },
	}),
	frame({ type: "content_block_stop", index: 0 }),
];

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
beforeAll(async () => {
	tempDir = TempDir.createSync("pi-server-tool-retry-");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"), { copilotBillingProbe: false });
	modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	vi.spyOn(claudeUsageProvider, "fetchUsage").mockResolvedValue(null);
	authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
});
afterAll(() => {
	vi.restoreAllMocks();
	authStorage.close();
	tempDir.removeSync();
});

/** One prompt against a stand-in server whose first answer is `first`; every later request gets an answer. */
async function promptOnce(name: string, first: string) {
	let requests = 0;
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			requests++;
			return new Response(requests === 1 ? first : answered, { headers: { "content-type": "text/event-stream" } });
		},
	});
	const model = { ...bundled(SONNET), baseUrl: `http://127.0.0.1:${server.port}` };
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.baseDelayMs": 5,
		"retry.modelFallback": false,
		"providers.deltaTunnel": false,
	});
	settings.setModelRole("default", sel(model));
	const stream = createSettingsAwareStreamFn(settings);
	const agent = new Agent({
		getApiKey: () => "anthropic-test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: (target, context, options) =>
			stream(target, context, { ...options, apiKey: "anthropic-test-key", providerRetryWait: async () => {} }),
	});
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.join(name));
	const session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
	const events = recordEvents(session);
	try {
		await session.prompt("Go");
		await session.waitForIdle();
		await sessionManager.flush();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("the session has no file");
		const reopened = await SessionManager.open(file);
		const stored = reopened
			.getBranch()
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
		await reopened.close();
		const last = session.messages.at(-1);
		return {
			requests,
			retries: events("auto_retry_start").length,
			stopReason: last?.role === "assistant" ? last.stopReason : last?.role,
			reason: last?.role === "assistant" ? last.errorMessage?.split(":", 1)[0] : undefined,
			storedReplayUnsafe:
				stored?.type === "message" && stored.message.role === "assistant"
					? stored.message.errorReplayUnsafe
					: undefined,
		};
	} finally {
		await session.dispose();
		await sessionManager.close();
	}
}

it("sends a request once when its stream breaks after a server tool the turn leaves out", async () => {
	const seen = {
		ended: await promptOnce("ended", [opened, ...codeCall].join("")),
		overloaded: await promptOnce("overloaded", [opened, ...codeCall, overload].join("")),
		overloadedBeforeAnyBlock: await promptOnce("before", [opened, overload].join("")),
	};

	expect(seen).toEqual({
		ended: {
			requests: 1,
			retries: 0,
			stopReason: "error",
			reason: "Anthropic stream envelope error",
			storedReplayUnsafe: true,
		},
		overloaded: {
			requests: 1,
			retries: 0,
			stopReason: "error",
			reason: "Anthropic stream envelope error",
			storedReplayUnsafe: true,
		},
		// Control: nothing ran before the overload, so the request is still sent again.
		overloadedBeforeAnyBlock: {
			requests: 2,
			retries: 0,
			stopReason: "stop",
			reason: undefined,
			storedReplayUnsafe: undefined,
		},
	});
});

/** The image service's fallback: the same context with the image inline. */
class InlineFallback extends ImageUrlService {
	override async fallbackContext(context: Context, _model: Model): Promise<Context> {
		return imageContext(false);
	}
}

function imageContext(url: boolean): Context {
	return {
		systemPrompt: ["Test"],
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "Look" },
					{
						type: "image",
						mimeType: "image/png",
						data: "aW1hZ2U=",
						...(url ? { url: "https://images.test/blob" } : {}),
					},
				],
				timestamp: 0,
			},
		],
	};
}

it("does not send it again with inline images after a server tool ran", async () => {
	const sse = { headers: { "content-type": "text/event-stream" } };
	const firstAnswers = {
		"code execution call, then the body ends": () => new Response([opened, ...codeCall].join(""), sse),
		// Control: the provider refuses the image URL before anything ran, so the inline request still goes out.
		"the image URL refused before any block": () =>
			Response.json(
				{ type: "error", error: { type: "invalid_request_error", message: "Unable to download the file." } },
				{ status: 400 },
			),
	};
	const seen: Record<string, unknown> = {};
	for (const [name, first] of Object.entries(firstAnswers)) {
		const carriedUrl: boolean[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				carriedUrl.push((await request.text()).includes("https://images.test/blob"));
				return carriedUrl.length === 1 ? first() : new Response(answered, sse);
			},
		});
		const model = { ...bundled(SONNET), baseUrl: `http://127.0.0.1:${server.port}` };
		const service = new InlineFallback(tempDir.join("images"), [], { daemon: false });
		const stream = wrapStreamFnWithBlobUrlFallback(
			(target, context, options) =>
				streamSimple(target, context, {
					...options,
					apiKey: "anthropic-test-key",
					providerRetryWait: async () => {},
				}),
			() => service,
		);
		const result = await (await stream(model, imageContext(true), {})).result();
		seen[name] = { carriedUrl, stopReason: result.stopReason, errorReplayUnsafe: result.errorReplayUnsafe };
	}

	expect(seen).toEqual({
		"code execution call, then the body ends": { carriedUrl: [true], stopReason: "error", errorReplayUnsafe: true },
		"the image URL refused before any block": {
			carriedUrl: [true, false],
			stopReason: "stop",
			errorReplayUnsafe: undefined,
		},
	});
});
