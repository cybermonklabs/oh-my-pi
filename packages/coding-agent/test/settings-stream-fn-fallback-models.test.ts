import { describe, expect, it, spyOn } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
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
		["drops non-string and blank entries", [1, "claude-opus-5", null, "  "], ["claude-opus-5"]],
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
