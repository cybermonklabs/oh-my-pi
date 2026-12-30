import { describe, expect, test, vi } from "bun:test";
import { buildParams, convertTools, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getOpenAIResponsesProviderSessionState } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { toProviderContext } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context, DeveloperMessage, Model, Tool, UserMessage } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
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

test("a Responses prefix replacement drops only previous-chain reasoning even at equal timestamps", () => {
	const model = boundModel(OPENAI);
	const oldReasoning = { type: "reasoning", summary: [], encrypted_content: "fixture-before-cutoff" };
	const newReasoning = { type: "reasoning", summary: [], encrypted_content: "fixture-after-cutoff" };
	const oldAnswer = {
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text: "Earlier visible answer" }],
	};
	const newAnswer = {
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text: "Later visible answer" }],
	};
	const assistant = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	} satisfies Omit<AssistantMessage, "content" | "timestamp">;
	const context: Context = {
		systemPrompt: [SYSTEM],
		messages: [
			user(FIRST, 1),
			{
				...assistant,
				content: [{ type: "text", text: "Earlier visible answer" }],
				providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [oldReasoning, oldAnswer]),
				timestamp: 4,
			},
			user(NEXT, 3),
			{
				...assistant,
				content: [{ type: "text", text: "Later visible answer" }],
				providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [newReasoning, newAnswer]),
				responsesReasoningEpoch: "current-chain",
				timestamp: 4,
			},
		],
	};
	const prefix = { previous: undefined, keepsSystemPrompt: true, record() {}, recordSystemPrompt() {} };

	const control = buildParams(model, context, { openAIResponsesPrefix: prefix }, undefined);
	expect(control.params.input as unknown).toEqual([
		systemItem,
		textItem("user", FIRST),
		oldReasoning,
		oldAnswer,
		textItem("user", NEXT),
		newReasoning,
		newAnswer,
	]);

	const reset = buildParams(
		model,
		context,
		{ openAIResponsesPrefix: { ...prefix, reasoningCutoff: 4, reasoningEpoch: "current-chain" } },
		undefined,
	);
	expect(reset.params.input as unknown).toEqual([
		systemItem,
		textItem("user", FIRST),
		oldAnswer,
		textItem("user", NEXT),
		newReasoning,
		newAnswer,
	]);
});

describe("Responses fresh chain payload hook", () => {
	const model = boundModel(OPENAI);
	const context: Context = { systemPrompt: [SYSTEM], messages: [user(FIRST, 1)] };
	const prefix = { previous: undefined, keepsSystemPrompt: true, record() {}, recordSystemPrompt() {} };
	const expectedInput = [systemItem, textItem("user", FIRST)];

	function completedResponse(id: string, reasoning?: Record<string, unknown>): Response {
		const message = {
			type: "message",
			role: "assistant",
			id: `msg_${id}`,
			status: "completed",
			content: [{ type: "output_text", text: "Answer" }],
		};
		const items = reasoning ? [reasoning, message] : [message];
		const events = [
			{ type: "response.created", response: { id, status: "in_progress" } },
			...items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
			{ type: "response.completed", response: { id, status: "completed" } },
		];
		return new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}`, {
			headers: { "content-type": "text/event-stream" },
		});
	}

	function streamWithPayloadHook(startsFreshChain: boolean, replace: (input: unknown[]) => Record<string, unknown>) {
		const sent: unknown[] = [];
		const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			sent.push(JSON.parse(String(init?.body)));
			return completedResponse("resp_fixture");
		});
		const stream = streamOpenAIResponses(model, toProviderContext(context, model), {
			apiKey: "test-key",
			preferWebsockets: false,
			fetch,
			openAIResponsesPrefix: { ...prefix, startsFreshChain },
			onPayload: payload => {
				const request = payload as { input: unknown[] };
				expect(request.input).toEqual(expectedInput);
				return { ...request, ...replace(request.input) };
			},
		});
		return { stream, fetch, sent };
	}

	test("refuses an extra-body anchor the chain builder did not select", async () => {
		const fetch = vi.fn(async () => completedResponse("resp_fixture"));
		const response = await streamOpenAIResponses(model, toProviderContext(context, model), {
			apiKey: "test-key",
			preferWebsockets: false,
			fetch,
			extraBody: { previous_response_id: "resp_old" },
			openAIResponsesPrefix: { ...prefix, reasoningEpoch: "accepted-local-policy" },
		}).result();
		expect(fetch).not.toHaveBeenCalled();
		expect(response.stopReason).toBe("error");
		expect(response.errorMessage).toContain("cannot reuse a previous response ID");
	});

	test.each([
		["explicit type", { type: "item_reference", id: "msg_old" }],
		["omitted type", { id: "msg_old" }],
		["null type", { type: null, id: "msg_old" }],
	] as const)("rejects an old item reference with %s", async (_kind, reference) => {
		const { stream, fetch } = streamWithPayloadHook(true, input => ({ input: [...input, reference] }));
		const result = await stream.result();

		expect(fetch).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("no prior opaque state");
	});

	test.each([
		["conversation ID", { conversation: "conv_old" }, "no prior opaque state"],
		["previous response ID", { previous_response_id: "resp_old" }, "cannot reuse a previous response ID"],
	] as const)("rejects an old %s", async (_kind, continuation, error) => {
		const { stream, fetch } = streamWithPayloadHook(true, () => continuation);
		const result = await stream.result();

		expect(fetch).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(error);
	});

	test.each([
		["redacts", [{ role: "developer", content: "[redacted]" }, textItem("user", FIRST)]],
		["removes", [textItem("user", FIRST)]],
	] as const)("fails closed when the hook %s the required policy", async (_edit, input) => {
		const { stream, fetch } = streamWithPayloadHook(true, () => ({ input }));
		const result = await stream.result();

		expect(fetch).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("new leading policy");
	});

	test("sends the leading policy and applies a hook that leaves it intact", async () => {
		const { stream, sent } = streamWithPayloadHook(true, () => ({ metadata: { fixture: "allowed" } }));
		await stream.result();

		expect(sent).toEqual([expect.objectContaining({ input: expectedInput, metadata: { fixture: "allowed" } })]);
	});

	test("still restores the kept leading policy when not starting a fresh chain", async () => {
		const { stream, sent } = streamWithPayloadHook(false, input => ({ input: input.slice(1) }));
		await stream.result();

		expect(sent).toEqual([expect.objectContaining({ input: expectedInput })]);
	});

	test.each([
		["accepts current reasoning on", "unchanged", undefined],
		["refuses an old response ID on", "anchor", "cannot reuse a previous response ID"],
		["refuses hook-added reasoning on", "reasoning", "no prior opaque state"],
		["refuses a removed policy on", "policy", "new leading policy"],
	] as const)("%s a stale-anchor full retry", (_label, edit, error) => checkLineageRequest("full", edit, error));

	test.each([
		["accepts a metadata edit on", "unchanged", undefined],
		["rejects a replaced anchor on", "anchor", "must keep its previous response ID"],
		["rejects a server item reference on", "reference", "no prior opaque state"],
		["rejects hook-added reasoning on", "reasoning", "no prior opaque state"],
	] as const)("%s a re-anchored delta", (_label, edit, error) => checkLineageRequest("delta", edit, error));

	async function checkLineageRequest(
		phase: "full" | "delta",
		edit: "unchanged" | "anchor" | "reasoning" | "policy" | "reference",
		expectedError?: string,
	) {
		const reasoning = { type: "reasoning", summary: [{ type: "summary_text", text: "Current reasoning" }] };
		const sent: Record<string, unknown>[] = [];
		const hookAnchors: unknown[] = [];
		const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			sent.push(JSON.parse(String(init?.body)));
			if (phase === "full" && sent.length === 2) {
				return Response.json(
					{ error: { message: "previous_response_id not found", code: "previous_response_not_found" } },
					{ status: 404 },
				);
			}
			return completedResponse(sent.length === 1 ? "resp_reset" : "resp_replayed", reasoning);
		});
		const options = {
			apiKey: "test-key",
			fetch,
			preferWebsockets: false,
			statefulResponses: true,
			sessionId: "fixture-reanchored-chain",
			providerSessionState: new Map(),
		};
		const lineage = { ...prefix, reasoningEpoch: "current-chain" };
		const accepted = await streamOpenAIResponses(model, toProviderContext(context, model), {
			...options,
			openAIResponsesPrefix: { ...lineage, startsFreshChain: true },
		}).result();
		const next = await streamOpenAIResponses(
			model,
			toProviderContext({ ...context, messages: [...context.messages, accepted, user(NEXT, 2)] }, model),
			{
				...options,
				openAIResponsesPrefix: lineage,
				onPayload: payload => {
					const body = payload as Record<string, unknown>;
					const isDelta = body.previous_response_id !== undefined;
					hookAnchors.push(body.previous_response_id);
					if (isDelta !== (phase === "delta")) return;
					if (edit === "anchor") {
						body.previous_response_id = "resp_before_reset";
						return;
					}
					const input = body.input as unknown[];
					if (edit === "reasoning") return { ...body, input: [...input, { type: "reasoning", summary: [] }] };
					if (edit === "reference") return { ...body, input: [...input, { type: null, id: "msg_old" }] };
					if (edit === "policy") return { ...body, input: input.slice(1) };
					return { ...body, metadata: { fixture: "allowed" } };
				},
			},
		).result();

		expect(hookAnchors).toEqual(phase === "full" ? ["resp_reset", undefined] : ["resp_reset"]);
		if (phase === "full") expect(sent[1]?.previous_response_id).toBe("resp_reset");
		if (expectedError !== undefined) {
			expect(sent).toHaveLength(phase === "full" ? 2 : 1);
			expect(next.stopReason).toBe("error");
			expect(next.errorMessage).toContain(expectedError);
		} else {
			expect(next.stopReason).toBe("stop");
			if (phase === "full") {
				expect(sent).toHaveLength(3);
				expect(sent[2]?.previous_response_id).toBeUndefined();
				const input = sent[2]?.input as unknown[];
				expect(input[0]).toEqual(systemItem);
				expect(input).toContainEqual(reasoning);
			} else {
				expect(sent).toHaveLength(2);
				expect(sent[1]?.previous_response_id).toBe("resp_reset");
				expect(sent[1]?.metadata).toEqual({ fixture: "allowed" });
			}
		}
	}
});
