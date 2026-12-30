import { describe, expect, test } from "bun:test";
import {
	buildCompactionV2Request,
	requestCompactionV2Streaming,
	requestOpenAiRemoteCompaction,
	requestRemoteCompaction,
} from "@oh-my-pi/pi-agent-core/compaction/openai";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import { setCodexAttestationProvider } from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

/**
 * Remote compaction sends the session's history to the model's provider (OpenAI's `/responses/compact`, V2
 * streaming compaction, a configured remote endpoint). Each request passes pi-ai's model-call checkpoint: a
 * held model sends nothing, and each attempt asks the guards right before it goes out. Synthetic responses only.
 */
// Wording the V2 retry reads as a passing failure: a held attempt is not repeated, whatever its reason says.
const HOLD = "The route is cooling (overloaded).";
const USER_ITEM = { type: "message", role: "user", content: [{ type: "input_text", text: "real user" }] };
const COMPACTION_ITEM = { type: "compaction", encrypted_content: "enc_123" };
/** A ChatGPT-OAuth-shaped access token: its account id claim makes V1 wait for a Codex attestation. */
const CODEX_ACCOUNT_TOKEN = `header.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" } }),
).toString("base64url")}.signature`;

function makeOpenAiModel(overrides: Partial<ModelSpec<"openai-responses">> = {}): Model<"openai-responses"> {
	return buildModel({
		id: "gpt-5",
		name: "GPT-5",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...overrides,
	});
}

const V2_MODEL = makeOpenAiModel({
	remoteCompaction: { enabled: true, v2StreamingEnabled: true, v2Endpoint: "https://compact.example/v1/responses" },
});

function sseResponse(events: Array<Record<string, unknown>>): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const event of events) {
				controller.enqueue(encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`));
			}
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function v2Completed(): Response {
	return sseResponse([
		{ type: "response.output_item.done", output_index: 0, item: COMPACTION_ITEM },
		{ type: "response.completed" },
	]);
}

/** Registers a guard that holds `model` while `isHeld()` is true; `remove` ends it. */
function guardFor(model: Model, isHeld: () => boolean): { remove: () => void } {
	return {
		remove: addModelCallGuard({ refuse: candidate => (isHeld() && candidate.id === model.id ? HOLD : undefined) }),
	};
}

describe("remote compaction passes the model-call checkpoint", () => {
	test.each([
		["V1 /responses/compact sends nothing while a hold stands", true, 0],
		["V1 /responses/compact is sent with no hold (control)", false, 1],
	])("%s", async (_label, held, expectedRequests) => {
		const model = makeOpenAiModel();
		let requests = 0;
		const fetchMock: FetchImpl = async () => {
			requests++;
			return Response.json({ output: [COMPACTION_ITEM] });
		};
		const guard = guardFor(model, () => held);
		try {
			const outcome = await requestOpenAiRemoteCompaction(
				model,
				"test-key",
				[USER_ITEM],
				"instructions",
				undefined,
				{
					fetch: fetchMock,
				},
			).then(
				() => "sent",
				(error: unknown) => error,
			);

			expect(requests).toBe(expectedRequests);
			if (held) expect(outcome).toBeInstanceOf(ModelCallRefusedError);
			else expect(outcome).toBe("sent");
		} finally {
			guard.remove();
		}
	});

	// A Codex model waits for its attestation before the POST: a hold that begins during that wait holds the POST.
	test.each([
		["V1 holds a POST whose hold begins during the Codex attestation wait", true, 0],
		["V1 sends after the Codex attestation wait when no hold begins (control)", false, 1],
	])("%s", async (_label, holdInAttestation, expectedRequests) => {
		const model = makeOpenAiModel({ provider: "openai-codex" });
		let held = false;
		let attestations = 0;
		let requests = 0;
		const guard = guardFor(model, () => held);
		setCodexAttestationProvider(async () => {
			attestations++;
			held = holdInAttestation;
			return "attestation";
		});
		try {
			const outcome = await requestOpenAiRemoteCompaction(
				model,
				CODEX_ACCOUNT_TOKEN,
				[USER_ITEM],
				"instructions",
				undefined,
				{
					fetch: (async () => {
						requests++;
						return Response.json({ output: [COMPACTION_ITEM] });
					}) as FetchImpl,
				},
			).then(
				() => "sent",
				(error: unknown) => error,
			);

			expect(attestations).toBe(1);
			expect(requests).toBe(expectedRequests);
			if (holdInAttestation) expect(outcome).toBeInstanceOf(ModelCallRefusedError);
			else expect(outcome).toBe("sent");
		} finally {
			setCodexAttestationProvider(undefined);
			guard.remove();
		}
	});

	test.each([
		["V2 streaming compaction sends nothing while a hold stands", true, 0],
		["V2 streaming compaction is sent with no hold (control)", false, 1],
	])("%s", async (_label, held, expectedRequests) => {
		let requests = 0;
		const guard = guardFor(V2_MODEL, () => held);
		try {
			const outcome = await requestCompactionV2Streaming(
				V2_MODEL,
				"test-key",
				buildCompactionV2Request(V2_MODEL, {
					model: V2_MODEL.id,
					input: [USER_ITEM],
					instructions: "instructions",
					stream: true,
					store: false,
				}),
				undefined,
				{
					fetch: (async () => {
						requests++;
						return v2Completed();
					}) as FetchImpl,
					retryWait: async () => {},
				},
			).then(
				() => "sent",
				(error: unknown) => error,
			);

			expect(requests).toBe(expectedRequests);
			if (held) expect(outcome).toBeInstanceOf(ModelCallRefusedError);
			else expect(outcome).toBe("sent");
		} finally {
			guard.remove();
		}
	});

	// V2 retries a transient failure after a backoff: the retry asks the guards right before it goes out.
	test.each([
		["V2 holds its retry when a hold begins during the backoff", true, 1],
		["V2 retries after the backoff when no hold begins (control)", false, 2],
	])("%s", async (_label, holdDuringWait, expectedRequests) => {
		let held = false;
		let requests = 0;
		const guard = guardFor(V2_MODEL, () => held);
		try {
			const outcome = await requestCompactionV2Streaming(
				V2_MODEL,
				"test-key",
				buildCompactionV2Request(V2_MODEL, {
					model: V2_MODEL.id,
					input: [USER_ITEM],
					instructions: "instructions",
					stream: true,
					store: false,
				}),
				undefined,
				{
					fetch: (async () => {
						requests++;
						if (requests === 1)
							return new Response("try again", { status: 500, statusText: "Internal Server Error" });
						return v2Completed();
					}) as FetchImpl,
					retryWait: async () => {
						held = holdDuringWait;
					},
				},
			).then(
				() => "sent",
				(error: unknown) => error,
			);

			expect(requests).toBe(expectedRequests);
			if (holdDuringWait) expect(outcome).toBeInstanceOf(ModelCallRefusedError);
			else expect(outcome).toBe("sent");
		} finally {
			guard.remove();
		}
	});

	test.each([
		["a configured remote endpoint sends nothing while a hold stands", true, 0],
		["a configured remote endpoint is sent with no hold (control)", false, 1],
	])("%s", async (_label, held, expectedRequests) => {
		const model = makeOpenAiModel();
		let requests = 0;
		const guard = guardFor(model, () => held);
		try {
			const outcome = await requestRemoteCompaction(
				"https://summarizer.example/compact",
				{ systemPrompt: "system", prompt: "history", maxTokens: 64 },
				undefined,
				{
					fetch: (async () => {
						requests++;
						return Response.json({ summary: "summary" });
					}) as FetchImpl,
					model,
					apiKey: "not-a-secret",
				},
			).then(
				() => "sent",
				(error: unknown) => error,
			);

			expect(requests).toBe(expectedRequests);
			if (held) expect(outcome).toBeInstanceOf(ModelCallRefusedError);
			else expect(outcome).toBe("sent");
		} finally {
			guard.remove();
		}
	});

	// The guards are asked right before the request goes out, after the header and `onPayload` waits.
	test.each([
		["a configured remote endpoint holds a request whose hold begins during its onPayload hook", true, 0],
		["a configured remote endpoint sends after its onPayload hook with no hold (control)", false, 1],
	])("%s", async (_label, holdInHook, expectedRequests) => {
		const model = makeOpenAiModel();
		let held = false;
		let requests = 0;
		const guard = guardFor(model, () => held);
		try {
			const outcome = await requestRemoteCompaction(
				"https://summarizer.example/compact",
				{ systemPrompt: "system", prompt: "history", maxTokens: 64 },
				undefined,
				{
					fetch: (async () => {
						requests++;
						return Response.json({ summary: "summary" });
					}) as FetchImpl,
					model,
					apiKey: "not-a-secret",
					onPayload: async () => {
						held = holdInHook;
						return undefined;
					},
				},
			).then(
				() => "sent",
				(error: unknown) => error,
			);

			expect(requests).toBe(expectedRequests);
			if (holdInHook) expect(outcome).toBeInstanceOf(ModelCallRefusedError);
			else expect(outcome).toBe("sent");
		} finally {
			guard.remove();
		}
	});

	describe.each([
		{ cools: true, outcome: "is held when the model cools meanwhile", expectedRequests: 0 },
		{ cools: false, outcome: "is sent when it does not (control)", expectedRequests: 1 },
	])("a request that `beforeDispatch` parks, as a process pause does, $outcome", ({ cools, expectedRequests }) => {
		interface Sender {
			fetch: FetchImpl;
			beforeDispatch: () => Promise<void>;
		}
		const model = makeOpenAiModel();
		test.each([
			{
				protocol: "V1",
				answer: () => Response.json({ output: [COMPACTION_ITEM] }),
				send: (sender: Sender) =>
					requestOpenAiRemoteCompaction(model, "test-key", [USER_ITEM], "instructions", undefined, sender),
			},
			{
				protocol: "V2",
				answer: v2Completed,
				send: (sender: Sender) =>
					requestCompactionV2Streaming(
						V2_MODEL,
						"test-key",
						buildCompactionV2Request(V2_MODEL, {
							model: V2_MODEL.id,
							input: [USER_ITEM],
							instructions: "instructions",
							stream: true,
							store: false,
						}),
						undefined,
						sender,
					),
			},
			{
				protocol: "a configured remote endpoint",
				answer: () => Response.json({ summary: "summary" }),
				send: (sender: Sender) =>
					requestRemoteCompaction(
						"https://summarizer.example/compact",
						{ systemPrompt: "system", prompt: "history", maxTokens: 64 },
						undefined,
						{ ...sender, model, apiKey: "not-a-secret" },
					),
			},
		])("$protocol", async ({ answer, send }) => {
			let held = false;
			let requests = 0;
			const guard = guardFor(model, () => held);
			try {
				const outcome = await send({
					fetch: (async () => {
						requests++;
						return answer();
					}) as FetchImpl,
					beforeDispatch: async () => {
						held = cools;
					},
				}).then(
					() => "sent",
					(error: unknown) => error,
				);

				expect(requests).toBe(expectedRequests);
				if (cools) expect(outcome).toBeInstanceOf(ModelCallRefusedError);
				else expect(outcome).toBe("sent");
			} finally {
				guard.remove();
			}
		});
	});
});
