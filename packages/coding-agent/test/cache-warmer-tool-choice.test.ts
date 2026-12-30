import { describe, expect, test } from "bun:test";
import { type Context, type SimpleStreamOptions, streamSimple, type ToolChoice } from "@oh-my-pi/pi-ai";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { type } from "@oh-my-pi/omptype";
import { sendsNonDefaultToolChoice } from "../src/session/cache-warmer";

// No tool history: Bedrock offers no tools to a `none` turn then, so `none` changes the request on the wire too.
const context: Context = {
	systemPrompt: ["be terse"],
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
	tools: [{ name: "echo", description: "Echo text", parameters: type({ text: "string" }) }],
};

/** The payload the provider builds for `options`, caught before anything is sent. */
async function payloadOf(model: Model<Api>, options: SimpleStreamOptions): Promise<Record<string, unknown>> {
	const controller = new AbortController();
	let captured: Record<string, unknown> | undefined;
	await streamSimple(model, context, {
		apiKey: "test-key",
		...options,
		signal: controller.signal,
		onPayload: payload => {
			captured = payload as Record<string, unknown>;
			controller.abort();
		},
	}).result();
	if (captured === undefined) throw new Error(`${model.provider}/${model.id} built no payload`);
	return captured;
}

/** The parts of a payload that carry its tools and tool choice, with an explicit `auto` read as the default. */
function toolWire(model: Model<Api>, payload: Record<string, unknown>): string {
	if (model.api === "bedrock-converse-stream") {
		const config = payload.toolConfig as { tools?: unknown; toolChoice?: { auto?: unknown } } | undefined;
		const choice = config?.toolChoice?.auto ? undefined : config?.toolChoice;
		return JSON.stringify({ tools: config?.tools, choice });
	}
	const choice = payload.tool_choice as { type?: string } | undefined;
	return JSON.stringify({ tools: payload.tools, choice: choice?.type === "auto" ? undefined : choice });
}

const CHOICES: readonly ToolChoice[] = ["none", "any", "required", { type: "tool", name: "echo" }];

describe("sendsNonDefaultToolChoice", () => {
	test.each([
		["anthropic", "anthropic-messages"],
		["amazon-bedrock", "bedrock-converse-stream"],
	] as const)(
		"matches the tools and tool choice %s sends on %s, with and without reasoning",
		async (provider, api) => {
			const models = getBundledModels(provider).filter(model => model.api === api);
			const seen = { nonDefault: 0, asDefault: 0 };
			const mismatches: string[] = [];
			for (const model of models) {
				const efforts = model.reasoning ? [undefined, model.thinking?.efforts?.[0]] : [undefined];
				for (const reasoning of new Set(efforts)) {
					const base = { reasoning } satisfies SimpleStreamOptions;
					const defaultWire = toolWire(model, await payloadOf(model, base));
					for (const toolChoice of CHOICES) {
						const options = { ...base, toolChoice };
						const wireDiffers = toolWire(model, await payloadOf(model, options)) !== defaultWire;
						const predicted = sendsNonDefaultToolChoice({ model, options });
						if (predicted) seen.nonDefault++;
						else seen.asDefault++;
						if (predicted !== wireDiffers) {
							mismatches.push(`${model.id} ${JSON.stringify(options)}: rule ${predicted}, wire ${wireDiffers}`);
						}
					}
				}
			}
			expect(mismatches).toEqual([]);
			// Both answers occur, so the comparison could have failed either way.
			expect(seen.nonDefault).toBeGreaterThan(0);
			if (api === "bedrock-converse-stream") expect(seen.asDefault).toBeGreaterThan(0);
		},
	);

	test("reads the default and an explicit auto as the default on every route", () => {
		for (const provider of ["anthropic", "amazon-bedrock", "openai"] as const) {
			const [model] = getBundledModels(provider);
			expect(model).toBeDefined();
			if (!model) continue;
			expect(sendsNonDefaultToolChoice({ model, options: {} })).toBe(false);
			expect(sendsNonDefaultToolChoice({ model, options: { toolChoice: "auto" } })).toBe(false);
			expect(sendsNonDefaultToolChoice({ model, options: { toolChoice: "none" } })).toBe(true);
		}
	});
});
