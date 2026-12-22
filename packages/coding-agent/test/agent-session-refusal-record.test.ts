import { expect, it } from "bun:test";
import type { BodyInit } from "bun";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";

const REFUSED_THINKING = "Planning entr.rs around the watcher core";
const DONE: MockResponse = { content: ["Done"] };
const h = useSessionHarness();

function refusal(thinking?: string): MockResponse {
	return {
		content: thinking ? [{ type: "thinking", thinking }] : [],
		stopReason: "error",
		stopDetails: {
			type: "refusal",
			category: "reasoning_extraction",
			explanation: "Blocked.",
			fallback_credit_token: "credit-token",
		},
		errorMessage: "Refusal (reasoning_extraction): Blocked.",
	};
}

function refusalRecords(session: { sessionManager: SessionManager }) {
	return session.sessionManager
		.getEntries()
		.flatMap(entry => (entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE ? [entry] : []));
}

async function run(responses: readonly MockResponse[]) {
	const mock = createMockModel({ responses: [...responses] });
	const contexts: Context[] = [];
	const { session, agent } = h.create({
		streamFn: (model, context, options) => {
			contexts.push(structuredClone(context));
			return mock.stream(model, context, options);
		},
		settings: { "compaction.enabled": false, "retry.baseDelayMs": 1, "retry.modelFallback": false },
		defaultRole: true,
	});
	await session.prompt("Implement entr");
	await session.waitForIdle();
	return { contexts, records: refusalRecords(session), last: agent.state.messages.at(-1) };
}

it("resamples a mid-stream reasoning_extraction refusal on the same model without replaying it, and records it", async () => {
	const { contexts, records, last } = await run([refusal(REFUSED_THINKING), DONE]);

	expect(contexts).toHaveLength(2);
	expect(JSON.stringify(contexts[1]?.messages)).not.toContain(REFUSED_THINKING);
	expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
	expect(records).toHaveLength(1);
	expect(records[0]?.data).toMatchObject({
		stopType: "refusal",
		category: "reasoning_extraction",
		explanation: "Blocked.",
		content: [{ type: "thinking", thinking: REFUSED_THINKING }],
	});
	expect(JSON.stringify(records[0]?.data)).not.toContain("credit-token");
});

it.each([
	{
		label: "resamples only once per turn",
		responses: [refusal(REFUSED_THINKING), refusal(REFUSED_THINKING)],
		requests: 2,
		recorded: 2,
	},
	{
		label: "does not resample a refusal of the request itself",
		responses: [refusal(), DONE],
		requests: 1,
		recorded: 1,
	},
])("$label", async ({ responses, requests, recorded }) => {
	const { contexts, records } = await run(responses);
	expect(contexts).toHaveLength(requests);
	expect(records).toHaveLength(recorded);
});

function wire(event: string, fields: Record<string, unknown> = {}): string {
	return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...fields })}\n\n`;
}

const CYBER_REFUSAL = wire("message_delta", {
	delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" } },
});

/** One prompt whose first request streams `body()` from Anthropic; a later request is answered "Done". */
async function anthropicRun(body: () => BodyInit) {
	const followup = createMockModel({ handler: DONE });
	let requests = 0;
	const { session, agent } = h.create({
		streamFn: (model, context, options) => {
			if (requests++ > 0) return followup.stream(model, context, options);
			return streamSimple(model, context, {
				...options,
				apiKey: "test-key",
				fetch: async () => new Response(body(), { headers: { "content-type": "text/event-stream" } }),
			});
		},
		settings: { "compaction.enabled": false, "retry.baseDelayMs": 1, "retry.modelFallback": false },
		defaultRole: true,
	});
	await session.prompt("Probe the service");
	await session.waitForIdle();
	return {
		requests,
		records: refusalRecords(session).map(record => record.data),
		saved: session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "assistant").length,
		inContext: agent.state.messages.filter(message => message.role === "assistant" || message.role === "toolResult")
			.length,
	};
}

// Failure mode: a refusal that arrives while a tool call still streams, its stream then cut by a transport error, reads
// as a plain error: the session saves it, records no refusal, and sends the refused request to the same model again.
it.each([
	{ label: "left open", toolStop: [] },
	{ label: "finished", toolStop: [wire("content_block_stop", { index: 0 })] },
])("handles a refusal over a tool call $label, its stream then cut, as a refusal", async ({ toolStop }) => {
	const body = [
		wire("message_start", { message: { id: "msg_refused", usage: { input_tokens: 3, output_tokens: 0 } } }),
		wire("content_block_start", {
			index: 0,
			content_block: { type: "tool_use", id: "toolu_probe", name: "probe", input: {} },
		}),
		wire("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } }),
		...toolStop,
		CYBER_REFUSAL,
		wire("error", { error: { type: "overloaded_error", message: "Overloaded" } }),
	].join("");

	expect(await anthropicRun(() => body)).toMatchObject({
		requests: 1,
		records: [{ stopType: "refusal", category: "cyber" }],
		saved: 0,
		inContext: 0,
	});
});

// Failure mode: a refusal after shown text, its socket then dropped, is continued like a stalled stream: the session
// sends the same model a second request, the refused context plus a reminder to carry on from where the text stopped.
it.each([
	{
		label: "ends a refusal",
		refusal: [CYBER_REFUSAL],
		expected: { requests: 1, records: [{ stopType: "refusal", category: "cyber" }], saved: 0, inContext: 0 },
	},
	{ label: "continues a plain stall", refusal: [], expected: { requests: 2, records: [], saved: 2, inContext: 2 } },
])("$label after shown text whose socket then drops", async ({ refusal, expected }) => {
	const frames = [
		wire("message_start", { message: { id: "msg_text", usage: { input_tokens: 3, output_tokens: 0 } } }),
		wire("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
		wire("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Here is the plan" } }),
		wire("content_block_stop", { index: 0 }),
		...refusal,
	].join("");
	const dropped = () => {
		let sent = false;
		return new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent) return controller.error(new TypeError("The socket connection was closed unexpectedly"));
				sent = true;
				controller.enqueue(new TextEncoder().encode(frames));
			},
		});
	};

	expect(await anthropicRun(dropped)).toMatchObject(expected);
});
