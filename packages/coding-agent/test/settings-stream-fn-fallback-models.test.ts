import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersAnthropicServerSideFallbackModels } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { logger } from "@oh-my-pi/pi-utils";

function captureBase(): { fn: StreamFn; calls: Array<{ options?: SimpleStreamOptions }> } {
	const calls: Array<{ options?: SimpleStreamOptions }> = [];
	const fn: StreamFn = (_model, _context, options) => {
		calls.push({ options });
		return new AssistantMessageEventStream();
	};
	return { fn, calls };
}

const stubContext = { messages: [], tools: [], systemPrompt: [] } as unknown as Context;

function captureOptions(initial: Readonly<Record<string, unknown>>) {
	const { fn, calls } = captureBase();
	const wrapped = createSettingsAwareStreamFn(Settings.isolated(initial), fn);
	return (options: SimpleStreamOptions, model: Model) => {
		wrapped(model, stubContext, options);
		return calls.at(-1)?.options;
	};
}

describe("providers.anthropic.serverSideFallbackModels", () => {
	const fable = { id: "claude-fable-5", api: "anthropic-messages", provider: "anthropic" } as Model;
	it.each<[string, unknown[], string[]]>([
		["keeps configured order", ["claude-opus-5", "claude-opus-4-8"], ["claude-opus-5", "claude-opus-4-8"]],
		["drops non-string and blank entries", [1, "claude-opus-4-8", null, "  "], ["claude-opus-4-8"]],
		["trims whitespace", [" claude-opus-5 ", "\tclaude-opus-4-8\n"], ["claude-opus-5", "claude-opus-4-8"]],
		["caps at three", ["m1", "m2", "m3", "m4", "m5"], ["m1", "m2", "m3"]],
		["empty chain disables fallbacks", [], []],
	])("%s", (_title, chain, expected) => {
		const send = captureOptions({
			"providers.anthropic.serverSideFallback": true,
			"providers.anthropic.serverSideFallbackModels": chain,
		});
		expect(send({ apiKey: "k" }, fable)?.fallbacks).toEqual(
			expected.length ? expected.map(model => ({ model })) : undefined,
		);
	});

	it("sends no configured chain while the toggle is off", () => {
		const send = captureOptions({ "providers.anthropic.serverSideFallbackModels": ["claude-opus-4-8"] });
		expect(send({ apiKey: "k" }, fable)?.fallbacks).toBeUndefined();
	});

	it.each([
		{ ...fable, id: "claude-opus-4-8" },
		{ ...fable, id: "anthropic.claude-fable-5-1", provider: "amazon-bedrock", api: "bedrock-converse-stream" },
	] as Model[])("does not configure unsupported hosts or models: $id", model => {
		const send = captureOptions({
			"providers.anthropic.serverSideFallback": true,
			"providers.anthropic.serverSideFallbackModels": ["claude-opus-5"],
		});
		expect(send({ apiKey: "k" }, model)?.fallbacks).toBeUndefined();
	});

	it("warns once per overlong chain, not per request or when caller fallbacks win", () => {
		const warnings: unknown[] = [];
		const warn = spyOn(logger, "warn").mockImplementation(message => {
			if (String(message).includes("serverSideFallbackModels")) warnings.push(message);
		});
		try {
			const settings = Settings.isolated({
				"providers.anthropic.serverSideFallback": true,
				"providers.anthropic.serverSideFallbackModels": ["m1", "m2", "m3", "m4"],
			});
			const { fn, calls } = captureBase();
			const wrapped = createSettingsAwareStreamFn(settings, fn);
			wrapped(fable, stubContext, { fallbacks: [{ model: "caller" }] });
			expect(calls[0]?.options?.fallbacks).toEqual([{ model: "caller" }]);
			expect(warnings).toHaveLength(0);
			wrapped(fable, stubContext, {});
			wrapped(fable, stubContext, {});
			expect(warnings).toHaveLength(1);
			expect(calls[2]?.options?.fallbacks).toEqual([{ model: "m1" }, { model: "m2" }, { model: "m3" }]);
			cfgProvidersAnthropicServerSideFallbackModels.override(settings, ["n1", "n2", "n3", "n4"]);
			wrapped(fable, stubContext, {});
			expect(warnings).toHaveLength(2);
		} finally {
			warn.mockRestore();
		}
	});
});

function sseReply(): Response {
	const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const message = { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-fable-5", usage };
	const events: Array<Record<string, unknown>> = [
		{ type: "message_start", message: { ...message, stop_reason: null, stop_sequence: null } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Sends one request through the settings-aware stream, with settings read from a config.yml, and returns it. */
async function sendWithConfig(configYml: string) {
	const model = getBundledModel("anthropic", "claude-fable-5");
	if (!model) throw new Error("Expected bundled anthropic claude-fable-5");
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "server-side-fallback-"));
	try {
		await fs.writeFile(path.join(dir, "config.yml"), configYml);
		const settings = await Settings.loadReadOnly({ agentDir: dir, cwd: dir });
		const sent: Array<{ body: Record<string, unknown>; betas: string }> = [];
		const fetch = (async (_url: unknown, init?: RequestInit) => {
			sent.push({
				body: JSON.parse(requestBodyText(init) ?? "{}"),
				betas: new Headers(init?.headers).get("anthropic-beta") ?? "",
			});
			return sseReply();
		}) as FetchImpl;
		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const stream = await createSettingsAwareStreamFn(settings)(model, context, {
			apiKey: "sk-ant-api03-test",
			fetch,
		});
		await stream.result();
		return sent[0];
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("providers.anthropic.serverSideFallbackModels from config.yml", () => {
	it("sends the configured chain on the wire", async () => {
		const sent = await sendWithConfig(
			[
				"providers:",
				"  anthropic:",
				"    serverSideFallback: true",
				"    serverSideFallbackModels:",
				"      - claude-opus-5",
				"      - claude-opus-4-8",
				"",
			].join("\n"),
		);
		expect(sent?.betas).toContain("server-side-fallback-2026-06-01");
		expect(sent?.body.fallbacks).toEqual([{ model: "claude-opus-5" }, { model: "claude-opus-4-8" }]);
	});

	it("sends the catalog chain when the key is not set", async () => {
		const sent = await sendWithConfig(["providers:", "  anthropic:", "    serverSideFallback: true", ""].join("\n"));
		expect(sent?.body.fallbacks).toEqual([{ model: "claude-opus-5" }]);
	});
});
