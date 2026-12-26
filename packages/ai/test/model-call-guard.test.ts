import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { addModelCallGuard, ModelCallRefusedError, runInModelCallScope, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { assertModelCallAllowed } from "@oh-my-pi/pi-ai/model-call-guard";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { rerank } from "@oh-my-pi/pi-ai/rerank";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { submitVideo } from "@oh-my-pi/pi-ai/video";
import { applyFinalizeResult } from "@oh-my-pi/pi-ai/providers/assistant-stream";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { Api, AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

/**
 * The process-wide model-call checkpoint: a registered guard sees every call before its request is
 * built and how every call it let through ended. Synthetic responses only.
 */
const MOCK_API_SOURCE = "test/model-call-guard";
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] };

let removals: Array<() => void> = [];
beforeEach(() => registerMockApi(MOCK_API_SOURCE));
afterEach(() => {
	for (const remove of removals) remove();
	removals = [];
	unregisterCustomApis(MOCK_API_SOURCE);
});

describe("model-call guard", () => {
	it("holds a call a guard refuses: no request, one error naming the reason", async () => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		removals.push(addModelCallGuard({ refuse: () => "held: cyber_policy" }));

		const result = await streamSimple(model, context).result();

		expect(model.calls).toHaveLength(0);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("held: cyber_policy");
	});

	it("lets other models through, and reports how each call ended", async () => {
		const openai = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		const claude = createMockModel({
			provider: "anthropic",
			id: "claude-sonnet-4-5",
			handler: { stopReason: "error", errorMessage: "cyber_policy: refused" },
		});
		const settled: string[] = [];
		removals.push(
			addModelCallGuard({
				refuse: model => (model.id === "held-model" ? "held" : undefined),
				settled: (model, outcome) =>
					settled.push(`${model.id}:${(outcome as { stopReason?: string }).stopReason ?? "thrown"}`),
			}),
		);

		const first = streamSimple(openai, context);
		await first.result();
		const second = await streamSimple(claude, context).result();

		expect(openai.calls).toHaveLength(1);
		expect(claude.calls).toHaveLength(1);
		expect(second.errorMessage).toContain("cyber_policy");
		expect(settled).toEqual(["gpt-5.5:stop", "claude-sonnet-4-5:error"]);
	});

	it("reports a call's end before the caller's own wait on it resumes", async () => {
		const model = createMockModel({ id: "gpt-5.5", handler: { stopReason: "error", errorMessage: "refused" } });
		const order: string[] = [];
		removals.push(addModelCallGuard({ refuse: () => undefined, settled: () => order.push("guard") }));

		await streamSimple(model, context).result();
		order.push("caller");

		expect(order).toEqual(["guard", "caller"]);
	});

	it("holds a request-style call with ModelCallRefusedError and sends nothing", async () => {
		const model = { api: "openai-speech", provider: "openai", id: "gpt-4o-mini-tts" } as Model<Api>;
		removals.push(addModelCallGuard({ refuse: () => "held: cyber_policy" }));

		const error = await synthesizeSpeech(model, { text: "hello" } as never, {} as never).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(error).toBeInstanceOf(ModelCallRefusedError);
		expect((error as Error).message).toBe("held: cyber_policy");
	});

	// A refusal is read from the error's code: a `code` field, the code in a code position of the text
	// (`code=cyber_policy`, a body's `"code": "cyber_policy"`), or OpenAI's own sentence for it. The same word in a
	// provider name, a model id or a guard's reason is no refusal.
	describe("a cyber_policy refusal is read from the error's code", () => {
		it.each([
			["a provider name", "fixture-cyber_policy-openai/gpt-5.5 failed with HTTP 503"],
			["a model id", "openai/gpt-5.5-cyber_policy failed with HTTP 503"],
			["a guard's reason", "held: cyber_policy"],
		])("not from the word in %s", (_where, text) => {
			expect(AIError.isCyberPolicyRefusal(text)).toBe(false);
			expect(AIError.isCyberPolicyRefusal(new Error(text))).toBe(false);
			expect(AIError.isCyberPolicyRefusal({ stopReason: "error", errorMessage: text })).toBe(false);
			expect(AIError.classifyGatewayError(new Error(text)).message).not.toContain("(code=cyber_policy)");
		});

		// Control: the code in each code position, and OpenAI's sentence, are refusals, so the rows above can fail.
		it.each([
			["a code field", Object.assign(new Error("Request rejected"), { code: "cyber_policy" })],
			["the code in the text", new Error("400 Request rejected (code=cyber_policy)")],
			["a body's code", new Error('400 {"error":{"type":"invalid_request_error","code":"cyber_policy"}}')],
			["OpenAI's sentence", new Error("This content was flagged for possible cybersecurity risk.")],
		])("from %s (control)", (_where, error) => {
			expect(AIError.isCyberPolicyRefusal(error)).toBe(true);
		});
	});

	// A held call sent nothing, so no provider judged it: it is no refusal even when the guard's reason carries the
	// code in a code position (a reason quoting an earlier failure, say).
	describe("a held call is no provider refusal, whatever its reason carries", () => {
		const reason = "held after an earlier failure (code=cyber_policy)";

		it("for the failure a held stream ends with, which the gateway answers as an ordinary failure", async () => {
			const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
			removals.push(addModelCallGuard({ refuse: () => reason }));

			const held = await streamSimple(model, context).result();

			expect(model.calls).toHaveLength(0);
			expect(AIError.isCyberPolicyRefusal(held)).toBe(false);
			expect(AIError.classifyGatewayError(held)).toEqual({ status: 502, type: "upstream_error", message: reason });
		});

		it("for a held request-style call, plain or wrapped as a cause", () => {
			const model = createMockModel({ id: "gpt-5.5" });
			const held = new ModelCallRefusedError(model, reason);

			expect(AIError.isCyberPolicyRefusal(held)).toBe(false);
			expect(AIError.isCyberPolicyRefusal(new Error("native compaction failed", { cause: held }))).toBe(false);
			expect(AIError.classifyGatewayError(held).type).toBe("upstream_error");
		});

		it("for a provider's failure built from a held call", async () => {
			const model = createMockModel({ id: "gpt-5.5" });
			const output = { role: "assistant", stopReason: "stop" } as AssistantMessage;

			applyFinalizeResult(output, await AIError.finalize(new ModelCallRefusedError(model, reason)));

			expect(output.errorMessage).toBe(reason);
			expect(AIError.isCyberPolicyRefusal(output)).toBe(false);
		});

		// A transport that reads the guards at its own send and builds its failed reply itself (not through
		// `finalize`): the reply the call ends with is still the held one, so no provider path has to carry the mark.
		it.each([
			["a hold read at the transport's own send", true],
			["a failure of the transport's own, with the same text (control)", false],
		])("for a reply a transport builds itself after %s", async (_name, holdAtSend) => {
			const api = "test-model-call-guard-own-reply" as Api;
			const model = buildModel({
				id: "gpt-5.5",
				name: "gpt-5.5",
				api,
				provider: "own-reply",
				baseUrl: "https://own-reply.invalid",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			});
			// The guard holds only the transport's own read, so the call reaches the transport.
			let atSend = false;
			removals.push(addModelCallGuard({ refuse: () => (holdAtSend && atSend ? reason : undefined) }));
			let sent = 0;
			registerCustomApi(
				api,
				() => {
					const events = new AssistantMessageEventStream();
					void (async () => {
						await Promise.resolve();
						let text = reason;
						try {
							atSend = true;
							assertModelCallAllowed(model);
							sent++;
						} catch (error) {
							text = (error as Error).message;
						}
						const failure = {
							role: "assistant",
							content: [],
							api,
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
							stopReason: "error",
							errorMessage: text,
							timestamp: 0,
						} satisfies AssistantMessage;
						events.push({ type: "error", reason: "error", error: failure });
					})();
					return events;
				},
				MOCK_API_SOURCE,
			);

			const reply = await streamSimple(model, context).result();

			expect(sent).toBe(holdAtSend ? 0 : 1);
			expect(reply.errorMessage).toBe(reason);
			expect(AIError.isHeldModelCall(reply)).toBe(holdAtSend);
			expect(AIError.isCyberPolicyRefusal(reply)).toBe(!holdAtSend);
		});

		// A hold marks only the call it holds: a transport whose call makes a nested model call, held at its first
		// read, and then meets the provider's own refusal, ends on that refusal, not on a held reply. The control
		// makes no nested call.
		it.each([
			["after a nested call held at its first read", true],
			["with no nested call (control)", false],
		])("keeps the outer call's own provider refusal %s", async (_name, nested) => {
			const api = "test-model-call-guard-nested" as Api;
			const outer = buildModel({
				id: "gpt-5.5",
				name: "gpt-5.5",
				api,
				provider: "nested-outer",
				baseUrl: "https://nested-outer.invalid",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			});
			const child = createMockModel({ id: "child-model", handler: { content: ["hi"] } });
			removals.push(
				addModelCallGuard({ refuse: model => (model.id === child.id ? "held: child cools" : undefined) }),
			);
			let childReply: AssistantMessage | undefined;
			registerCustomApi(
				api,
				() => {
					const events = new AssistantMessageEventStream();
					void (async () => {
						if (nested) childReply = await streamSimple(child, context).result();
						const refusal = {
							role: "assistant",
							content: [],
							api,
							provider: outer.provider,
							model: outer.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "error",
							errorMessage: "400 Request rejected. (code=cyber_policy)",
							timestamp: 0,
						} satisfies AssistantMessage;
						events.push({ type: "error", reason: "error", error: refusal });
					})();
					return events;
				},
				MOCK_API_SOURCE,
			);

			const reply = await streamSimple(outer, context).result();

			if (nested) {
				expect(child.calls).toHaveLength(0);
				expect(childReply && AIError.isHeldModelCall(childReply)).toBe(true);
			}
			expect({ held: AIError.isHeldModelCall(reply), refusal: AIError.isCyberPolicyRefusal(reply) }).toEqual({
				held: false,
				refusal: true,
			});
		});

		// Control: the same text from a provider is a refusal, so the rows above can fail.
		it("while the same text from a provider is a refusal (control)", async () => {
			const model = createMockModel({ id: "gpt-5.5", handler: { stopReason: "error", errorMessage: reason } });

			const failed = await streamSimple(model, context).result();

			expect(model.calls).toHaveLength(1);
			expect(AIError.isCyberPolicyRefusal(failed)).toBe(true);
			expect(AIError.isCyberPolicyRefusal(new Error(reason))).toBe(true);
		});
	});

	// Embeddings, rerank and video submission carry text that can be drawn from a conversation or written by a
	// model: while a guard holds the model they send nothing; with no guard the same call reaches the endpoint.
	describe.each([
		[
			"embed",
			"openai-embeddings",
			(model: Model<Api>, fetch: typeof globalThis.fetch) =>
				embed(model, { input: "hello", encodingFormat: "float" }, { apiKey: "test", fetch }),
		],
		[
			"rerank",
			"openrouter-rerank",
			(model: Model<Api>, fetch: typeof globalThis.fetch) =>
				rerank(model, { query: "hello", documents: ["a"] }, { apiKey: "test", fetch }),
		],
		[
			"submitVideo",
			"openrouter-video",
			(model: Model<Api>, fetch: typeof globalThis.fetch) =>
				submitVideo(model, { prompt: "hello" }, { apiKey: "test", fetch }),
		],
	] as const)("%s", (_name, api, call) => {
		const model = { api, provider: "openai", id: "held-model", baseUrl: "https://example.test/v1" } as Model<Api>;
		it.each([
			["holds the call while a guard holds the model, and sends nothing", true],
			["sends the call when no guard holds it (control)", false],
		])("%s", async (_case, held) => {
			let requests = 0;
			const fetch = (async () => {
				requests++;
				return new Response("{}", { status: 500 });
			}) as unknown as typeof globalThis.fetch;
			if (held) removals.push(addModelCallGuard({ refuse: () => "held: cyber_policy" }));

			const error = await call(model, fetch).then(
				() => undefined,
				(err: unknown) => err,
			);

			if (held) {
				expect(error).toBeInstanceOf(ModelCallRefusedError);
				expect(requests).toBe(0);
			} else {
				expect(requests).toBeGreaterThan(0);
			}
		});
	});

	it("lets every call through when no guard is registered, as before", async () => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });

		const result = await streamSimple(model, context).result();

		expect(model.calls).toHaveLength(1);
		expect(result.stopReason).toBe("stop");
	});

	it("a scoped guard sees its own scope's calls and unscoped calls, never another scope's", async () => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		const mine = {};
		const theirs = {};
		removals.push(addModelCallGuard({ refuse: () => "held: cyber_policy" }, mine));

		const inTheirs = await runInModelCallScope(theirs, () => streamSimple(model, context).result());
		const inMine = await runInModelCallScope(mine, () => streamSimple(model, context).result());
		const outside = await streamSimple(model, context).result();

		expect(inTheirs.stopReason).toBe("stop");
		expect(inMine.errorMessage).toBe("held: cyber_policy");
		expect(outside.errorMessage).toBe("held: cyber_policy");
		expect(model.calls).toHaveLength(1);
	});

	it("reports a call's end only to the guards of its scope", async () => {
		const model = createMockModel({ id: "gpt-5.5", handler: { stopReason: "error", errorMessage: "refused" } });
		const mine = {};
		const reported: string[] = [];
		removals.push(addModelCallGuard({ refuse: () => undefined, settled: () => reported.push("mine") }, mine));

		await runInModelCallScope({}, () => streamSimple(model, context).result());
		expect(reported).toEqual([]);
		await runInModelCallScope(mine, () => streamSimple(model, context).result());
		expect(reported).toEqual(["mine"]);
	});

	// A call can wait after the guards' first read (its key resolution here; a provider slot or its headers
	// elsewhere). The send reads them again, so a hold that began during the wait holds it.
	it.each([
		["holds a call whose hold began while it waited for its key", true, 0],
		["sends a call that waited for its key when no hold began (control)", false, 1],
	])("%s", async (_name, holdDuringWait, sent) => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		let held = false;
		removals.push(addModelCallGuard({ refuse: () => (held ? "held: cyber_policy" : undefined) }));

		const result = await streamSimple(model, context, {
			apiKey: async () => {
				held = holdDuringWait;
				return "key";
			},
		}).result();

		expect(model.calls).toHaveLength(sent);
		expect(result.stopReason).toBe(holdDuringWait ? "error" : "stop");
	});
});
