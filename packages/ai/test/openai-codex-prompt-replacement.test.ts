import { describe, expect, it } from "bun:test";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { AssistantMessage, Context, Model, UserMessage } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	captureFetch,
	createCodexTestContext,
	createStatefulCodexSse,
	installCodexTestHooks,
	installScriptedWebSocket,
	type MockWebSocket,
	nextTurn,
	replyWithAnswer,
	requireRecord,
	runCodex,
	sseResponse,
	wsSession,
} from "./helpers/tai5";

installCodexTestHooks();

const REFUSAL = "A replaced Responses system prompt cannot reuse a previous response ID";
const CUTOFF = 2_000;
const sol = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.2-sol");
/** The same model without prefix binding: a control that differs only in the catalog flag. */
const unbound: Model<"openai-codex-responses"> = { ...sol, thinking: { ...sol.thinking!, prefixBinding: false } };
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function user(content: string, timestamp: number, providerPayload?: UserMessage["providerPayload"]): UserMessage {
	return providerPayload
		? { role: "user", content, timestamp, providerPayload }
		: { role: "user", content, timestamp };
}

function assistant(
	timestamp: number,
	content: AssistantMessage["content"],
	providerPayload?: AssistantMessage["providerPayload"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: sol.id,
		usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
		stopReason: "stop",
		timestamp,
		...(providerPayload ? { providerPayload } : {}),
	};
}

/** A turn replayed from native items: an encrypted and a plaintext reasoning item, then the answer. */
function nativeTurn(label: string, timestamp: number): AssistantMessage {
	return assistant(
		timestamp,
		[{ type: "text", text: `Answer ${label}` }],
		createOpenAIResponsesHistoryPayload("openai-codex", [
			{ type: "reasoning", id: `rs_enc_${label}`, summary: [], encrypted_content: `enc-${label}` },
			{ type: "reasoning", id: `rs_plain_${label}`, summary: [{ type: "summary_text", text: `plain-${label}` }] },
			{
				type: "message",
				id: `msg_${label}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: `Answer ${label}` }],
			},
		]),
	);
}

/** A turn rebuilt from content blocks: its thinking signature embeds an encrypted reasoning item. */
function signedTurn(label: string, timestamp: number): AssistantMessage {
	const signature = JSON.stringify({
		type: "reasoning",
		id: `rs_sig_${label}`,
		summary: [],
		encrypted_content: `sig-${label}`,
	});
	return assistant(timestamp, [
		{ type: "thinking", thinking: `thought ${label}`, thinkingSignature: signature },
		{ type: "text", text: `Signed ${label}` },
	]);
}

/** A user turn that carries native replacement history, reasoning included. */
function compactedUser(label: string, timestamp: number): UserMessage {
	return user(
		`Compacted ${label}`,
		timestamp,
		createOpenAIResponsesHistoryPayload("openai-codex", [
			{ type: "message", role: "user", content: [{ type: "input_text", text: `Recovered ${label}` }] },
			{ type: "reasoning", id: `rs_compacted_${label}`, summary: [], encrypted_content: `enc-compacted-${label}` },
		]),
	);
}

function transcript(systemPromptReplacedAt?: number): Context {
	return {
		systemPrompt: ["Replaced policy."],
		...(systemPromptReplacedAt !== undefined ? { systemPromptReplacedAt } : {}),
		messages: [
			compactedUser("before", 500),
			nativeTurn("before", 1_000),
			user("Second question", 1_100),
			// A turn stamped exactly at the replacement counts as before it.
			signedTurn("before", CUTOFF),
			user("Third question", 2_100),
			nativeTurn("after", 3_000),
			user("Fourth question", 3_100),
			signedTurn("after", 3_500),
			compactedUser("after", 3_600),
			user("Fifth question", 3_700),
		],
	};
}

const BEFORE_MARKERS = ["enc-before", "plain-before", "sig-before", "enc-compacted-before"];
const AFTER_MARKERS = ["enc-after", "plain-after", "sig-after", "enc-compacted-after"];

async function wireInput(model: Model<"openai-codex-responses">, context: Context): Promise<string> {
	const body = await buildTransformedCodexRequestBody(model, context, undefined);
	return JSON.stringify(body.input);
}

describe("Codex requests after an opted-in system prompt replacement", () => {
	it("replays no reasoning or thinking signature from turns at or before the replacement", async () => {
		const wire = await wireInput(sol, transcript(CUTOFF));
		for (const marker of BEFORE_MARKERS) expect(wire).not.toContain(marker);
		// The visible conversation is unchanged.
		for (const text of ["Recovered before", "Answer before", "Signed before"]) expect(wire).toContain(text);
		// Reasoning issued after the replacement still replays.
		for (const marker of AFTER_MARKERS) expect(wire).toContain(marker);
	});

	it("keeps the earlier reasoning on a prefix-bound model without a replacement", async () => {
		const wire = await wireInput(sol, transcript());
		for (const marker of [...BEFORE_MARKERS, ...AFTER_MARKERS]) expect(wire).toContain(marker);
	});

	it("keeps the earlier reasoning on a model without prefix binding", async () => {
		const wire = await wireInput(unbound, transcript(CUTOFF));
		for (const marker of [...BEFORE_MARKERS, ...AFTER_MARKERS]) expect(wire).toContain(marker);
	});
});

const websocketModel: Model<"openai-codex-responses"> = { ...sol, preferWebsockets: true };
const sseModel: Model<"openai-codex-responses"> = { ...sol, preferWebsockets: false };

/** Websocket reply carrying an encrypted reasoning item, `enc-ws-<n>`, ahead of the answer. */
function replyWithReasoning(socket: MockWebSocket, _request: Record<string, unknown>, index: number): void {
	const n = index + 1;
	const reasoning = { type: "reasoning", id: `rs_ws_${n}`, summary: [], encrypted_content: `enc-ws-${n}` };
	socket.sendJson({ type: "response.created", response: { id: `resp_${n}` } });
	socket.sendJson({ type: "response.output_item.added", item: { ...reasoning, encrypted_content: undefined } });
	socket.sendJson({ type: "response.output_item.done", item: reasoning });
	socket.emitCodexResponse({
		messageId: `msg_${n}`,
		responseId: `resp_${n}`,
		text: `Answer ${n}`,
		terminalType: "response.completed",
	});
}

function setPreviousResponseId(id: string) {
	return (payload: unknown) => ({ ...requireRecord(payload, "payload"), previous_response_id: id });
}

function dropPreviousResponseId(payload: unknown) {
	const { previous_response_id: _dropped, ...rest } = requireRecord(payload, "payload");
	return rest;
}

describe("Codex websocket turns after an opted-in system prompt replacement", () => {
	it("replays the transcript without the old reasoning instead of chaining to the old response", async () => {
		const ws = installScriptedWebSocket(replyWithReasoning);
		using options = wsSession("replaced-prompt-replay");
		const first = createCodexTestContext("First question");
		const reply = await runCodex(websocketModel, first, options);
		expect(JSON.stringify(reply.providerPayload)).toContain("enc-ws-1");

		const second = { ...nextTurn(first, reply, "Second question"), systemPromptReplacedAt: Date.now() };
		const next = await runCodex(websocketModel, second, options);

		expect(next.stopReason).toBe("stop");
		expect(ws.requests).toHaveLength(2);
		expect(ws.requests[1]?.previous_response_id).toBeUndefined();
		const input = JSON.stringify(ws.requests[1]?.input);
		expect(input).not.toContain("enc-ws-1");
		for (const text of ["First question", "Answer 1", "Second question"]) expect(input).toContain(text);
	});

	it("refuses a payload hook that attaches the response from before the replacement", async () => {
		const ws = installScriptedWebSocket(replyWithReasoning);
		using options = wsSession("replaced-prompt-reattach");
		const first = createCodexTestContext("First question");
		const reply = await runCodex(websocketModel, first, options);

		const second = { ...nextTurn(first, reply, "Second question"), systemPromptReplacedAt: Date.now() };
		const next = await runCodex(websocketModel, second, { ...options, onPayload: setPreviousResponseId("resp_1") });

		expect(next.stopReason).toBe("error");
		expect(next.errorMessage).toContain(REFUSAL);
		expect(ws.requests).toHaveLength(1);
	});

	it.each([
		{ label: "points the chain at another response", onPayload: setPreviousResponseId("resp_other") },
		{ label: "drops the chain", onPayload: dropPreviousResponseId },
	])("refuses a payload hook that $label after the replacement", async ({ onPayload }) => {
		const ws = installScriptedWebSocket(replyWithAnswer);
		using options = wsSession("replaced-prompt-chain");
		const first = createCodexTestContext("First question");
		const reply = await runCodex(websocketModel, first, options);

		const second = { ...nextTurn(first, reply, "Second question"), systemPromptReplacedAt: Date.now() };
		const next = await runCodex(websocketModel, second, { ...options, onPayload });

		expect(next.stopReason).toBe("error");
		expect(next.errorMessage).toContain(REFUSAL);
		expect(ws.requests).toHaveLength(1);
	});

	it("sends a payload hook's frame that keeps the built chain after the replacement", async () => {
		const ws = installScriptedWebSocket(replyWithAnswer);
		using options = wsSession("replaced-prompt-kept-chain");
		const first = createCodexTestContext("First question");
		const reply = await runCodex(websocketModel, first, options);

		const second = { ...nextTurn(first, reply, "Second question"), systemPromptReplacedAt: Date.now() };
		const onPayload = (payload: unknown) => ({ ...requireRecord(payload, "payload"), service_tier: "flex" });
		const next = await runCodex(websocketModel, second, { ...options, onPayload });

		expect(next.stopReason).toBe("stop");
		expect(ws.requests.map(request => [request.previous_response_id, request.service_tier])).toEqual([
			[undefined, undefined],
			["resp_1", "flex"],
		]);
	});

	it("sends a payload hook's other response without a replacement", async () => {
		const ws = installScriptedWebSocket(replyWithAnswer);
		using options = wsSession("unreplaced-prompt-chain");
		const first = createCodexTestContext("First question");
		const reply = await runCodex(websocketModel, first, options);

		const second = nextTurn(first, reply, "Second question");
		const next = await runCodex(websocketModel, second, {
			...options,
			onPayload: setPreviousResponseId("resp_other"),
		});

		expect(next.stopReason).toBe("stop");
		expect(ws.requests[1]?.previous_response_id).toBe("resp_other");
	});
});

describe("Codex SSE turns after an opted-in system prompt replacement", () => {
	it("refuses a payload hook that attaches a previous response", async () => {
		const fetchImpl = captureFetch(() => sseResponse(createStatefulCodexSse("Answer", "resp_2")));
		const context = { ...createCodexTestContext("Question"), systemPromptReplacedAt: Date.now() };
		const result = await runCodex(sseModel, context, {
			fetch: fetchImpl,
			onPayload: setPreviousResponseId("resp_1"),
		});

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(REFUSAL);
		expect(fetchImpl.requests).toHaveLength(0);
	});

	it("sends a payload hook's previous response without a replacement", async () => {
		const fetchImpl = captureFetch(() => sseResponse(createStatefulCodexSse("Answer", "resp_2")));
		const result = await runCodex(sseModel, createCodexTestContext("Question"), {
			fetch: fetchImpl,
			onPayload: setPreviousResponseId("resp_1"),
		});

		expect(result.stopReason).toBe("stop");
		expect(fetchImpl.requests.map(request => request.body.previous_response_id)).toEqual(["resp_1"]);
	});
});
