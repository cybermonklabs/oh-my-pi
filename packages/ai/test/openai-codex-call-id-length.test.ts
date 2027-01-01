import { describe, expect, it } from "bun:test";
import {
	type InputItem,
	sanitizeCodexCallId,
	transformRequestBody,
} from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { normalizeResponsesToolCallIdForTransform } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { createCodexModel } from "./helpers";

const WIRE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const COMPOSITE_BASE = "call-29d8e702-6ebe-4a54-8e74-c5baf40191db-0";

describe("OpenAI Codex call_id sanitization and 64-char limit", () => {
	it("hashes an 80-character call_id deterministically into a valid wire id", () => {
		const raw80 = `call_${"a".repeat(75)}`;
		const sanitized = sanitizeCodexCallId(raw80);
		expect(sanitized).toMatch(WIRE_ID);
		expect(sanitizeCodexCallId(raw80)).toBe(sanitized);
	});

	it.each(["\n", "|"])("strips the %j delimiter from composite tool-call IDs", delimiter => {
		expect(sanitizeCodexCallId(`${COMPOSITE_BASE}${delimiter}fc_c261ee8d-f7b3-9690-b257-fe38974a7da0_0`)).toBe(
			COMPOSITE_BASE,
		);
	});

	it("hashes the canonical base so different composite item halves produce identical call_ids", () => {
		const longBase = `call_${"b".repeat(70)}`;
		const sanitized = sanitizeCodexCallId(`${longBase}|fc_itemA`);
		expect(sanitized).toBe(sanitizeCodexCallId(`${longBase}|fc_itemB`));
		expect(sanitized).toMatch(WIRE_ID);
	});

	it("disambiguates distinct short IDs with disallowed characters to prevent collisions", () => {
		const colon = sanitizeCodexCallId("call:a");
		expect(colon).not.toBe(sanitizeCodexCallId("call/a"));
		expect(colon).toMatch(WIRE_ID);
	});

	it.each(["|fc_123", "\nfc_123", "...", ""])("falls back to a valid non-empty id for degenerate %j", id => {
		expect(sanitizeCodexCallId(id)).toMatch(WIRE_ID);
	});

	it("sanitizes all call_ids in request body input and preserves pairing, including composite results", async () => {
		const longId = `call_${"x".repeat(75)}`;
		const newlineId = "call-3beb4b63-da41-43be-9d9e-ab6de73d451a-1532\nfc_7f6f19ef-e181-98a1-a109-b0be3568bf60_0";
		const baseId = `call_${"m".repeat(70)}`;
		const pairs: Array<[string, string]> = [
			[longId, longId],
			[newlineId, newlineId],
			// Foreign history: plain call id, composite result id.
			[baseId, `${baseId}|fc_result_1`],
		];
		const transformed = await transformRequestBody(
			{
				model: "gpt-6-astra",
				input: pairs.flatMap(([callId, resultId]) => [
					{ type: "function_call", call_id: callId, name: "bash", arguments: "{}" },
					{ type: "function_call_output", call_id: resultId, output: "done" },
				]),
			},
			createCodexModel("gpt-5.5"),
		);
		const input = transformed.input ?? [];
		expect(input.map(item => item.type)).toEqual(pairs.flatMap(() => ["function_call", "function_call_output"]));
		for (const item of input) expect(item.call_id).toMatch(WIRE_ID);
		for (let i = 0; i < input.length; i += 2) expect(input[i].call_id).toBe(input[i + 1].call_id);
	});

	it("end-to-end: converts session context with 80-char call_ids without exceeding 64 chars", async () => {
		const longId = `call_${"z".repeat(75)}`;
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const context: Context = {
			systemPrompt: ["You are a test assistant"],
			messages: [
				{
					role: "assistant",
					content: [{ type: "toolCall", id: longId, name: "bash", arguments: { command: "ls" } }],
					api: "openai-codex-responses",
					provider: "openai-codex",
					model: "gpt-5.5",
					usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				{
					role: "toolResult",
					toolCallId: longId,
					toolName: "bash",
					content: [{ type: "text", text: "file.txt" }],
					isError: false,
					timestamp: Date.now(),
				},
			],
		};
		const body = await buildTransformedCodexRequestBody(createCodexModel("gpt-5.5"), context, undefined);
		const input = body.input ?? [];
		for (const item of input) if (item.call_id) expect(item.call_id).toMatch(WIRE_ID);
		const call = input.find(item => item.type === "function_call");
		expect(call?.call_id).toMatch(WIRE_ID);
		expect(input.find(item => item.type === "function_call_output")?.call_id).toBe(call?.call_id);
	});

	it("normalizeResponsesToolCallIdForTransform normalizes composite and long IDs", () => {
		const [compCall, compItem] = normalizeResponsesToolCallIdForTransform("call_12345|fc_67890").split("|");
		expect(compCall).toBe("call_12345");
		expect(compItem).not.toBe("fc_67890");
		expect(compItem).toMatch(/^fc_.{0,61}$/);

		const [longCall, longItem] = normalizeResponsesToolCallIdForTransform(`call_${"x".repeat(80)}`).split("|");
		expect(longCall).toMatch(WIRE_ID);
		expect(longItem).toMatch(/^fc_.{0,61}$/);
	});
});

/** Freeze `value` and everything it holds, as a caller that owns stored history may. */
function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

// Stored history items belong to the caller: the request copies an item before it rewrites the
// item's call id or, for Responses Lite, an image's detail, and never writes to the stored item.
describe("OpenAI Codex request leaves stored history items unchanged", () => {
	const longId = `call_${"s".repeat(75)}`;
	const image = { type: "input_image", image_url: "data:image/png;base64,AAEC", detail: "high" };
	const storedItems = (): Array<Record<string, unknown>> => [
		{ type: "function_call", call_id: longId, name: "bash", arguments: "{}" },
		{ type: "function_call_output", call_id: longId, output: "done" },
		{ type: "message", role: "user", content: [{ ...image }] },
	];

	function send(route: "user" | "developer" | "inputPrefix", items: Array<Record<string, unknown>>, lite: boolean) {
		const model = createCodexModel("gpt-5.5");
		const messages: Context["messages"] = [{ role: "user", content: "Continue", timestamp: 0 }];
		if (route !== "inputPrefix") {
			messages.unshift({
				role: route,
				content: "Stored history",
				timestamp: 0,
				providerPayload: createOpenAIResponsesHistoryPayload(model.provider, items),
			});
		}
		const inputPrefix = route === "inputPrefix" ? (items as InputItem[]) : undefined;
		return buildTransformedCodexRequestBody(model, { messages }, { responsesLite: lite }, undefined, inputPrefix);
	}

	it.each([
		["user", false],
		["developer", false],
		["inputPrefix", false],
		["user", true],
		["developer", true],
		["inputPrefix", true],
	] as const)("sends frozen %s history (Responses Lite: %p)", async (route, lite) => {
		const body = await send(route, deepFreeze(storedItems()), lite);

		const input = body.input ?? [];
		const call = input.find(item => item.type === "function_call");
		expect(call?.call_id).toBe(sanitizeCodexCallId(longId));
		expect(input.find(item => item.type === "function_call_output")?.call_id).toBe(call?.call_id);
		const sentImage = input
			.flatMap(item => (Array.isArray(item.content) ? item.content : []))
			.find(part => part?.type === "input_image");
		expect(sentImage?.image_url).toBe(image.image_url);
		expect(sentImage?.detail).toBe(lite ? undefined : "high");
	});

	it.each([false, true])("does not write to shared mutable history (Responses Lite: %p)", async lite => {
		const items = storedItems();

		await send("user", items, lite);

		expect(items).toStrictEqual(storedItems());
	});
});
