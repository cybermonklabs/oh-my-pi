import { describe, expect, test } from "bun:test";
import { buildParams, convertTools } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getOpenAIResponsesProviderSessionState } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import type { Context, DeveloperMessage, Model, Tool, UserMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const OPENAI = "https://api.openai.com/v1";
const GATEWAY = "http://model-gateway.model-gateway.svc.cluster.local:4000/v1";
const SYSTEM = "Base instructions";
const FIRST = "First turn";
const NEXT = "Next turn";
const CHANGE = "Replace the reporting section with a short summary.";
const NOTICE = "An ordinary transcript notice.";
const utf8 = new TextEncoder();

function boundModel(baseUrl: string, supportsDeveloperRole = true): Model<"openai-responses"> {
	const model = buildModel({
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		provider: "openai",
		api: "openai-responses",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
		compat: {
			// The gateway needs an override to send system instructions as a developer item.
			...(baseUrl === GATEWAY || !supportsDeveloperRole ? { supportsDeveloperRole } : {}),
			// GPT-6.2's cacheable developer items opt out apart (`uncachedInstructions`), so a row
			// with the developer role off keeps top-level instructions only with that opt-out.
			...(supportsDeveloperRole ? {} : { uncachedInstructions: false }),
			statefulResponses: false,
		},
	});
	if (!model.thinking) throw new Error("Expected resolved GPT-6.2 thinking settings");
	return { ...model, thinking: { ...model.thinking, prefixBinding: true } };
}

function user(content: string, timestamp: number): UserMessage {
	return { role: "user", content, timestamp };
}

const systemItem = { role: "developer", content: SYSTEM };
function textItem(role: "developer" | "user", text: string) {
	return { role, content: [{ type: "input_text", text }] };
}

function expectInput(expected: readonly unknown[], resolved: readonly unknown[] | undefined): void {
	const actual = resolved ?? [];
	let offset = 0;
	for (let block = 0; block < Math.max(expected.length, actual.length); block++) {
		const want = JSON.stringify(expected[block]);
		const got = JSON.stringify(actual[block]);
		if (want !== got) {
			const before = utf8.encode(want);
			const after = utf8.encode(got);
			let byte = 0;
			while (byte < before.length && before[byte] === after[byte]) byte++;
			throw new Error(
				`first difference at byte ${offset + byte} in input block ${block}: expected ${want}, got ${got}`,
			);
		}
		offset += Buffer.byteLength(want ?? "");
	}
}

function tool(patterns: boolean): Tool {
	return {
		name: "lookup",
		description: "Look up a record by tag.",
		parameters: {
			type: "object",
			properties: {
				tag: { type: "string", ...(patterns ? { pattern: "^[A-Z]+$" } : {}) },
				aliases: { type: "array", items: { type: "string", ...(patterns ? { pattern: "^[a-z]+$" } : {}) } },
			},
			required: ["tag", "aliases"],
			additionalProperties: false,
		} as unknown as Tool["parameters"],
	};
}

function additionalToolRequests(model: Model<"openai-responses">) {
	const firstUser = user(FIRST, 1);
	const added: DeveloperMessage = {
		role: "developer",
		content: "The lookup tool is now available.",
		timestamp: 2,
		additionalTools: [tool(true)],
	};
	const messages = [firstUser, added];
	const build = (history: Context["messages"]) =>
		buildParams(model, { systemPrompt: [SYSTEM], messages: history }, undefined, undefined).params;
	// Use the wire conversion on an explicitly pattern-free schema. The expected declaration omits strict.
	const [declaration] = convertTools([tool(false)], false, model);
	if (declaration?.type !== "function") throw new Error("Expected one function declaration");
	const { type, name, description, parameters } = declaration;
	const item = { type: "additional_tools", role: "developer", tools: [{ type, name, description, parameters }] };
	const expected = [systemItem, textItem("user", FIRST), item];
	return { expected, build, messages };
}

for (const baseUrl of [OPENAI, GATEWAY]) {
	describe(`Responses append-only input at ${baseUrl}`, () => {
		test("promptChange goes at its transcript place as developer", () => {
			const message: DeveloperMessage = { role: "developer", content: CHANGE, timestamp: 2, promptChange: true };
			const { params } = buildParams(
				boundModel(baseUrl),
				{ systemPrompt: [SYSTEM], messages: [user(FIRST, 1), message, user(NEXT, 3)] },
				undefined,
				undefined,
			);
			expectInput(
				[systemItem, textItem("user", FIRST), textItem("developer", CHANGE), textItem("user", NEXT)],
				params.input,
			);
		});

		test("additional_tools goes at its transcript place with no schema pattern", () => {
			const { expected, build, messages } = additionalToolRequests(boundModel(baseUrl));
			const first = build(messages);
			expectInput(expected, first.input);
			expect(first.tools).toBeUndefined();
		});

		test("additional_tools keeps its bytes and place in the next request", () => {
			const { expected, build, messages } = additionalToolRequests(boundModel(baseUrl));
			const first = build(messages);
			const next = build([...messages, user(NEXT, 3)]);
			expectInput([...expected, textItem("user", NEXT)], next.input);
			expectInput(first.input ?? [], next.input?.slice(0, first.input?.length));
			expect(next.tools).toEqual(first.tools);
		});

		test("configuration_update keeps its bytes and place in the next request", () => {
			const model = boundModel(baseUrl);
			const state = getOpenAIResponsesProviderSessionState(model, new Map());
			const build = (messages: Context["messages"], reasoning: "low" | "high") =>
				buildParams(model, { systemPrompt: [SYSTEM], messages }, { sessionId: "effort-test", reasoning }, state)
					.params;
			const firstUser = user(FIRST, 1);
			const nextUser = user(NEXT, 2);
			const first = build([firstUser], "low");
			const changed = build([firstUser, nextUser], "high");
			const later = build([firstUser, nextUser, user("Another turn", 3)], "high");
			const update = { type: "configuration_update", reasoning: { effort: "high" } };
			const expected = [systemItem, textItem("user", FIRST), update, textItem("user", NEXT)];
			expectInput(expected, changed.input);
			expectInput([...expected, textItem("user", "Another turn")], later.input);
			expect(first.reasoning).toMatchObject({ effort: "low" });
			expect(changed.reasoning).toEqual(first.reasoning);
			expect(later.reasoning).toEqual(first.reasoning);
		});

		test("supportsDeveloperRole=false keeps top-level instructions", () => {
			const message: DeveloperMessage = { role: "developer", content: NOTICE, timestamp: 2 };
			const { params } = buildParams(
				boundModel(baseUrl, false),
				{ systemPrompt: [SYSTEM], messages: [user(FIRST, 1), message] },
				undefined,
				undefined,
			);
			expect(params.instructions).toBe(SYSTEM);
			expectInput([textItem("user", FIRST), textItem("user", NOTICE)], params.input);
		});

		test("ordinary transcript developer messages keep role user", () => {
			const notice: DeveloperMessage = { role: "developer", content: NOTICE, timestamp: 1 };
			const { params } = buildParams(
				boundModel(baseUrl),
				{ systemPrompt: [SYSTEM], messages: [notice, user(FIRST, 2)] },
				undefined,
				undefined,
			);
			expect(params.instructions).toBeUndefined();
			expectInput([systemItem, textItem("user", NOTICE), textItem("user", FIRST)], params.input);
		});
	});
}
