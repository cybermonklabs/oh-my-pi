import { afterEach, describe, expect, it, vi } from "bun:test";
import { type CompactionPreparation, compact, DEFAULT_COMPACTION_SETTINGS } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import * as codexResponses from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { AssistantMessage, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as piUtils from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { Agent } from "../src/agent";

afterEach(() => {
	vi.restoreAllMocks();
});

const REPLACED_AT = 2000;

describe("side requests carry the prompt replacement time", () => {
	const sideRequest = [{ role: "user" as const, content: [{ type: "text" as const, text: "Q?" }], timestamp: 1 }];
	const makeAgent = (transformed: Array<number | undefined>) =>
		new Agent({
			initialState: { model: createMockModel({ responses: [] }), systemPrompt: ["system"], tools: [] },
			transformProviderContext: context => {
				transformed.push(context.systemPromptReplacedAt);
				return context;
			},
		});

	it("buildSideRequestContext sets systemPromptReplacedAt from the agent's reader", async () => {
		const transformed: Array<number | undefined> = [];
		const agent = makeAgent(transformed);
		agent.setSystemPromptReplacedAt(() => REPLACED_AT);

		const context = await agent.buildSideRequestContext(sideRequest);

		expect(context.systemPromptReplacedAt).toBe(REPLACED_AT);
		// Set before the provider transform, as the main loop sets it.
		expect(transformed).toEqual([REPLACED_AT]);
	});

	it("buildSideRequestContext leaves systemPromptReplacedAt unset without a reader", async () => {
		const transformed: Array<number | undefined> = [];
		const context = await makeAgent(transformed).buildSideRequestContext(sideRequest);

		expect(context.systemPromptReplacedAt).toBeUndefined();
		expect(Object.hasOwn(context, "systemPromptReplacedAt")).toBe(false);
		expect(transformed).toEqual([undefined]);
	});
});

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A Responses model with remote compaction over `protocol`; `prefixBinding` binds its reasoning to the prompt prefix. */
function responsesModel(protocol: "v1" | "v2", prefixBinding: boolean): Model<"openai-responses"> {
	return buildModel({
		id: "prefix-bound-test",
		name: "Prefix Bound Test",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low], ...(prefixBinding && { prefixBinding }) },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
		remoteCompaction: { enabled: true, v2StreamingEnabled: protocol === "v2" },
	});
}

function preparation(protocol: "v1" | "v2"): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
		turnPrefixMessages: [],
		recentMessages: [{ role: "user", content: "recent", timestamp: 2 }],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: protocol === "v2" },
	};
}

/** The encrypted reasoning of the assistant turn at `timestamp`. */
const reasoningAt = (timestamp: number) => ({
	type: "reasoning",
	id: `rs_${timestamp}`,
	summary: [],
	encrypted_content: `opaque-reasoning-at-${timestamp}`,
});

/**
 * The live context a host builds. Assistant turns at 1500 and 2500 keep their reasoning in a thinking signature;
 * the turn at 1700 keeps it in its native Responses history.
 */
function liveContext(model: Model, systemPromptReplacedAt: number | undefined): Context {
	const assistant = (timestamp: number, extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningAt(timestamp)) },
			{ type: "text", text: `answer at ${timestamp}` },
		],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp,
		...extra,
	});
	const question = (timestamp: number) => ({
		role: "user" as const,
		content: [{ type: "text" as const, text: `question at ${timestamp}` }],
		timestamp,
	});
	return {
		systemPrompt: ["REPLACED SYSTEM"],
		messages: [
			question(1000),
			assistant(1500),
			question(1600),
			assistant(1700, {
				content: [{ type: "text", text: "answer at 1700" }],
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: model.provider,
					dt: true,
					items: [
						reasoningAt(1700),
						{
							type: "message",
							role: "assistant",
							id: "msg_1700",
							content: [{ type: "output_text", text: "answer at 1700", annotations: [] }],
							status: "completed",
						},
					],
				},
			}),
			question(2400),
			assistant(2500),
			question(3000),
		],
		tools: [],
		...(systemPromptReplacedAt !== undefined && { systemPromptReplacedAt }),
	};
}

/** Records each request and answers V1 with a compaction item and V2 with a streamed one. */
function recordFetch(): { fetch: FetchImpl; requests: Array<{ url: string; body: Record<string, unknown> }> } {
	const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = String(input);
		requests.push({
			url,
			body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {},
		});
		const item = { type: "compaction", encrypted_content: "enc" };
		if (url.endsWith("/responses/compact")) return Response.json({ output: [item] });
		const events = [
			{ type: "response.output_item.done", output_index: 0, item },
			{
				type: "response.completed",
				response: { id: "response-enc", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
			},
		];
		const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	};
	return { fetch, requests };
}

const ALL_TURNS = [1500, 1700, 2500];

describe("remote compaction carries the live context's prompt replacement time", () => {
	const cases = [
		{
			label: "replays no reasoning from turns at or before the replacement",
			prefixBinding: true,
			replacedAt: REPLACED_AT,
			replayed: [2500],
		},
		{
			label: "replays all reasoning without a replacement time",
			prefixBinding: true,
			replacedAt: undefined,
			replayed: ALL_TURNS,
		},
		{
			label: "replays the reasoning of turns after the replacement",
			prefixBinding: true,
			replacedAt: 1000,
			replayed: ALL_TURNS,
		},
		{
			label: "replays all reasoning on a model that does not bind it to the prompt",
			prefixBinding: false,
			replacedAt: REPLACED_AT,
			replayed: ALL_TURNS,
		},
	];
	it.each((["v1", "v2"] as const).flatMap(protocol => cases.map(entry => ({ protocol, ...entry }))))(
		"$protocol compaction $label",
		async ({ protocol, prefixBinding, replacedAt, replayed }) => {
			const model = responsesModel(protocol, prefixBinding);
			const { fetch, requests } = recordFetch();

			await compact(preparation(protocol), model, "test-key", undefined, undefined, {
				fetch,
				buildProviderContext: async () => liveContext(model, replacedAt),
			});

			expect(requests).toHaveLength(1);
			expect(new URL(requests[0]!.url).pathname).toBe(protocol === "v1" ? "/v1/responses/compact" : "/v1/responses");
			const sent = JSON.stringify(requests[0]!.body);
			// The request carries the live history: each turn is there, with or without its reasoning.
			expect(sent).toContain("REPLACED SYSTEM");
			for (const timestamp of ALL_TURNS) expect(sent).toContain(`answer at ${timestamp}`);
			const input = (requests[0]!.body.input ?? []) as Array<Record<string, unknown>>;
			const reasoningBlobs = input.filter(item => item.type === "reasoning").map(item => item.encrypted_content);
			expect(reasoningBlobs).toEqual(replayed.map(timestamp => reasoningAt(timestamp).encrypted_content));
			expect(ALL_TURNS.filter(timestamp => sent.includes(`opaque-reasoning-at-${timestamp}`))).toEqual(replayed);
		},
	);

	it.each([
		{ label: "the replacing prompt's notices alone", replacedAt: REPLACED_AT, told: ["told at 2600"] },
		{
			label: "every prompt notice without a replacement",
			replacedAt: undefined,
			told: ["told at 1600", "told at 2600"],
		},
	])("compaction on a model that keeps its sent prompt carries $label", async ({ replacedAt, told }) => {
		for (const protocol of ["v1", "v2"] as const) {
			const model = responsesModel(protocol, true);
			const { fetch, requests } = recordFetch();
			const live = liveContext(model, replacedAt);
			for (const timestamp of [1600, 2600]) {
				const at = live.messages.findIndex(message => message.timestamp > timestamp);
				const notice = {
					role: "developer" as const,
					content: `told at ${timestamp}`,
					promptChange: true,
					timestamp,
				};
				live.messages.splice(at, 0, notice);
			}

			await compact(preparation(protocol), model, "test-key", undefined, undefined, {
				fetch,
				buildProviderContext: async () => live,
			});

			const sent = JSON.stringify(requests[0]!.body);
			expect(
				Array.from(sent.matchAll(/told at \d+/g), ([text]) => text),
				protocol,
			).toEqual([...told]);
		}
	});

	it("Codex V2 compaction passes the replacement time to the request body builder", async () => {
		vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
		const build = vi.spyOn(codexResponses, "buildTransformedCodexRequestBody");
		const model: Model = {
			...responsesModel("v2", true),
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.example/backend-api",
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
		};
		const { fetch, requests } = recordFetch();

		await compact(preparation("v2"), model, "test-key", undefined, undefined, {
			fetch,
			buildProviderContext: async () => liveContext(model, REPLACED_AT),
		});

		expect(requests).toHaveLength(1);
		const turnContexts = build.mock.calls.map(call => call[1]).filter(context => context.systemPrompt !== undefined);
		expect(turnContexts).toHaveLength(1);
		expect(turnContexts[0]?.systemPrompt).toEqual(["REPLACED SYSTEM"]);
		expect(turnContexts[0]?.systemPromptReplacedAt).toBe(REPLACED_AT);
	});
});
