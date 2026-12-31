import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	addModelCallGuard,
	createNativeJudge,
	isAuthRetryableError,
	ModelCallRefusedError,
	retryTransientCompletion,
	runInModelCallScope,
	stream,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

/** The process-wide model-call checkpoint: a registered guard is asked about a call before its request is built. */
const MOCK_API_SOURCE = "test/model-call-guard";
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] };

let removals: Array<() => void> = [];
beforeEach(() => registerMockApi(MOCK_API_SOURCE));
afterEach(() => {
	for (const remove of removals) remove();
	removals = [];
	unregisterCustomApis(MOCK_API_SOURCE);
});

const JUDGE = {
	api: "typesafe",
	provider: "typesafe",
	id: "jev-preview",
	baseUrl: "https://judge.example.test/",
	input: ["text"],
} as Model<Api>;

describe("model-call guard", () => {
	it.each([
		{ entry: "stream", call: stream },
		{ entry: "streamSimple", call: streamSimple },
	])("holds a call of $entry a guard refuses: no request, one error naming the reason", async ({ call }) => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		removals.push(addModelCallGuard({ refuse: () => "held: the route cools" }));

		const result = await call(model, context).result();

		expect(model.calls).toHaveLength(0);
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "held: the route cools", content: [] });
	});

	it("lets other models through", async () => {
		const openai = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		const claude = createMockModel({ provider: "anthropic", id: "held-model", handler: { content: ["hi"] } });
		removals.push(addModelCallGuard({ refuse: model => (model.id === "held-model" ? "held" : undefined) }));

		await streamSimple(openai, context).result();
		await streamSimple(claude, context).result();

		expect(openai.calls).toHaveLength(1);
		expect(claude.calls).toHaveLength(0);
	});

	it("lets every call through when no guard is registered", async () => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });

		const result = await streamSimple(model, context).result();

		expect(model.calls).toHaveLength(1);
		expect(result.stopReason).toBe("stop");
	});

	it("is not asked about a call whose route the caller's router chose", async () => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		removals.push(addModelCallGuard({ refuse: () => "held" }));

		await streamSimple(model, context, { routeChosen: true, apiKey: async () => "key" }).result();
		await stream(model, context, { routeChosen: true }).result();

		expect(model.calls).toHaveLength(2);
	});

	it.each([
		{ state: "holds", held: true, requests: 0 },
		{ state: "sends, with no guard (control),", held: false, requests: 1 },
	])("$state a native judgment of a catalog model", async ({ held, requests }) => {
		let sent = 0;
		const judge = createNativeJudge(JUDGE, {
			apiKey: "test",
			fetch: async () => {
				sent++;
				return new Response("{}", { status: 400 });
			},
		});
		if (held) removals.push(addModelCallGuard({ refuse: () => "held: the route cools" }));

		const error = await judge
			.judge({ state: "done", questions: { done: { type: "noul", instructions: "Is it done?" } } })
			.catch((cause: unknown) => cause);

		expect(sent).toBe(requests);
		expect(error instanceof ModelCallRefusedError).toBe(held);
	});

	// A held call sent nothing, so no provider judged it, even when the guard's reason quotes an earlier failure.
	describe.each([
		{
			quoted: "a refusal",
			reason: "held after an earlier failure (code=cyber_policy)",
			flag: AIError.Flag.ContentBlocked,
		},
		{ quoted: "a usage limit", reason: "The route is cooling (usage limit reached).", flag: AIError.Flag.UsageLimit },
		{ quoted: "an overload", reason: "The route is cooling (503 overloaded).", flag: AIError.Flag.Transient },
	])("a held call whose reason quotes $quoted is no failure of the provider", ({ reason, flag }) => {
		it("as the reply a held stream ends with, which nothing asks for again", async () => {
			const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
			removals.push(addModelCallGuard({ refuse: () => reason }));
			let attempts = 0;

			const held = await retryTransientCompletion(
				() => {
					attempts++;
					return streamSimple(model, context).result();
				},
				{ baseDelayMs: 1 },
			);

			expect(attempts).toBe(1);
			expect(AIError.isHeldModelCall(held)).toBe(true);
			expect(AIError.classifyMessage(held)).toBe(0);
			expect(AIError.isCyberPolicyRefusal(held)).toBe(false);
			expect(isAuthRetryableError(held)).toBe(false);
		});

		it("as the error of a request-style call, plain or wrapped as a cause", () => {
			const held = new ModelCallRefusedError(createMockModel({ id: "gpt-5.5" }), reason);
			for (const error of [held, new Error("native compaction failed", { cause: held })]) {
				expect(AIError.isHeldModelCall(error)).toBe(true);
				expect(AIError.classify(error)).toBe(0);
				expect(AIError.isCyberPolicyRefusal(error)).toBe(false);
				expect(isAuthRetryableError(error)).toBe(false);
			}
		});

		it("while the same text from a provider is one (control)", async () => {
			const model = createMockModel({ id: "gpt-5.5", handler: { stopReason: "error", errorMessage: reason } });

			const failed = await streamSimple(model, context).result();

			expect(AIError.isHeldModelCall(failed)).toBe(false);
			expect(AIError.is(AIError.classifyMessage(failed), flag)).toBe(true);
			expect(AIError.is(AIError.classify(new Error(reason)), flag)).toBe(true);
			expect(AIError.isCyberPolicyRefusal(failed)).toBe(flag === AIError.Flag.ContentBlocked);
		});
	});

	it("a scoped guard sees its own scope's calls and unscoped calls, never another scope's", async () => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		const mine = {};
		const theirs = {};
		removals.push(addModelCallGuard({ refuse: () => "held" }, mine));

		const inTheirs = await runInModelCallScope(theirs, () => streamSimple(model, context).result());
		const inMine = await runInModelCallScope(mine, () => streamSimple(model, context).result());
		const outside = await streamSimple(model, context).result();

		expect(inTheirs.stopReason).toBe("stop");
		expect(inMine.errorMessage).toBe("held");
		expect(outside.errorMessage).toBe("held");
		expect(model.calls).toHaveLength(1);
	});

	it.each([
		{ name: "holds a call whose hold began while it waited for its key", holdDuringWait: true, sent: 0 },
		{ name: "sends a call that waited for its key when no hold began (control)", holdDuringWait: false, sent: 1 },
	])("$name", async ({ holdDuringWait, sent }) => {
		const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
		let held = false;
		removals.push(addModelCallGuard({ refuse: () => (held ? "held" : undefined) }));

		const result = await streamSimple(model, context, {
			apiKey: async () => {
				held = holdDuringWait;
				return "key";
			},
		}).result();

		expect(model.calls).toHaveLength(sent);
		expect(result.stopReason).toBe(holdDuringWait ? "error" : "stop");
	});

	it("holds a call whose hold began while it waited for its provider slot", async () => {
		const asked = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();
		const model = createMockModel({
			id: "gpt-5.5",
			handler: async () => {
				asked.resolve();
				await answered.promise;
				return { content: ["hi"] };
			},
		});
		let held = false;
		removals.push(addModelCallGuard({ refuse: () => (held ? "held" : undefined) }));
		const options = { maxInFlightRequests: { [model.provider]: 1 } };

		const first = streamSimple(model, context, options).result();
		const second = streamSimple(model, context, options).result();
		await asked.promise;
		held = true;
		answered.resolve();

		expect((await first).stopReason).toBe("stop");
		expect((await second).errorMessage).toBe("held");
		expect(model.calls).toHaveLength(1);
	});

	describe.each([
		{ cools: true, outcome: "is held when the model cools meanwhile" },
		{ cools: false, outcome: "is sent when it does not (control)" },
	])("a call that `beforeDispatch` parks, as a process pause does, $outcome", ({ cools }) => {
		/** Parks the first attempt; `release` lets it go, after the model started to cool or not. */
		function park() {
			let cooling = false;
			removals.push(addModelCallGuard({ refuse: () => (cooling ? "held" : undefined) }));
			const parked = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			let open = false;
			return {
				beforeDispatch: () => {
					if (open) return undefined;
					parked.resolve();
					return gate.promise;
				},
				async release() {
					await parked.promise;
					cooling = cools;
					open = true;
					gate.resolve();
				},
			};
		}

		it.each([
			{ slot: "without a provider slot", limit: undefined },
			{ slot: "with one it gives up while it waits", limit: 1 },
		])("$slot", async ({ limit }) => {
			const model = createMockModel({ id: "gpt-5.5", handler: { content: ["hi"] } });
			const { beforeDispatch, release } = park();

			const call = streamSimple(model, context, {
				beforeDispatch,
				maxInFlightRequests: limit === undefined ? undefined : { [model.provider]: limit },
			}).result();
			await release();

			expect((await call).errorMessage).toBe(cools ? "held" : undefined);
			expect(model.calls).toHaveLength(cools ? 0 : 1);
		});

		it("on the GitLab workflow transport", async () => {
			const model = buildModel({
				id: "duo-chat",
				name: "Duo Chat",
				api: "gitlab-duo-agent",
				provider: "gitlab-duo-agent",
				baseUrl: "https://gitlab.example.test",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8_192,
			});
			let requests = 0;
			const { beforeDispatch, release } = park();

			const call = streamSimple(model, context, {
				apiKey: "test",
				beforeDispatch,
				fetch: async () => {
					requests++;
					return new Response("{}", { status: 400 });
				},
			}).result();
			await release();

			expect(AIError.isHeldModelCall(await call)).toBe(cools);
			expect(requests > 0).toBe(!cools);
		});

		it.each([
			{ api: "anthropic-messages", provider: "anthropic", id: "claude-local" },
			{ api: "openai-completions", provider: "custom", id: "chat-local" },
			{ api: "openai-responses", provider: "custom", id: "responses-local" },
		] as const)("as the repeat of an $api provider, on a route its router chose", async ({ api, provider, id }) => {
			const model = buildModel({
				id,
				name: id,
				api,
				provider,
				baseUrl: "https://provider.example.test",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8_192,
			});
			let requests = 0;
			const { beforeDispatch, release } = park();

			const call = streamSimple(model, context, {
				apiKey: "test",
				routeChosen: true,
				beforeDispatch: () => (requests > 0 ? beforeDispatch() : undefined),
				fetch: async () => {
					requests++;
					return requests === 1
						? new Response("overloaded", { status: 503, headers: { "retry-after": "0" } })
						: new Response('{"error":{"message":"bad"}}', { status: 400 });
				},
			}).result();
			await release();

			const reply = await call;
			expect(requests).toBe(cools ? 1 : 2);
			expect(AIError.isHeldModelCall(reply)).toBe(cools);
			if (cools) expect(reply.errorMessage).toBe("held");
		});

		it("as a native judgment", async () => {
			let requests = 0;
			const judge = createNativeJudge(JUDGE, {
				apiKey: "test",
				fetch: async () => {
					requests++;
					return new Response("{}", { status: 400 });
				},
			});
			const { beforeDispatch, release } = park();

			const call = judge
				.judge(
					{ state: "done", questions: { done: { type: "noul", instructions: "Is it done?" } } },
					{ beforeDispatch },
				)
				.catch((cause: unknown) => cause);
			await release();

			expect((await call) instanceof ModelCallRefusedError).toBe(cools);
			expect(requests).toBe(cools ? 0 : 1);
		});
	});
});
