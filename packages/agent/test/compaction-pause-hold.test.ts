import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	type CompactionPreparation,
	compact,
	createFileOps,
	DEFAULT_COMPACTION_SETTINGS,
} from "@oh-my-pi/pi-agent-core/compaction";
import {
	buildCompactionV2Request,
	requestCompactionV2Streaming,
	requestOpenAiRemoteCompaction,
	requestRemoteCompaction,
} from "@oh-my-pi/pi-agent-core/compaction/openai";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai";
import * as authRetry from "@oh-my-pi/pi-ai/auth-retry";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as piUtils from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

/** A caller's hold that stays closed until the test opens it, counting how often it was awaited. */
function gate() {
	const opened = Promise.withResolvers<void>();
	const state = { awaited: 0 };
	return {
		state,
		hold: () => {
			state.awaited++;
			return opened.promise;
		},
		open: () => opened.resolve(),
	};
}

/** Lets every queued continuation run, so a request that is not held reaches the fetch. */
async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
	const body = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const openAiModel = buildModel({
	id: "gpt-5",
	name: "GPT-5",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400_000,
	maxTokens: 128_000,
	remoteCompaction: {
		enabled: true,
		v2StreamingEnabled: true,
		v2Endpoint: "https://compact.example/v1/responses",
		model: "gpt-5-compact",
	},
}) as Model<"openai-responses">;

const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "real user" }] };

/** A Codex model whose V2 compaction goes through the native Codex transport (no compaction endpoint of its own). */
const codexModel = buildModel({
	id: "gpt-5.5",
	name: "GPT-5.5",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	preferWebsockets: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400_000,
	maxTokens: 128_000,
	remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
}) as Model<"openai-codex-responses">;

const codexToken = `header.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" } }),
).toString("base64url")}.signature`;

// The remote-compaction requests fetch on their own and never reach a
// completion wrapper, so a host that gates its requests (`/pause`) could not
// hold them: each one went out while the caller's `beforeDispatch` was still
// pending. Every remote transport now awaits the hold before its fetch.
describe("remote compaction holds every request at the caller's beforeDispatch", () => {
	test("compact() holds a remoteEndpoint summary until the hold opens", async () => {
		const { state, hold, open } = gate();
		const sent: string[] = [];
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "kept",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			recentMessages: [{ role: "user", content: "recent turn", timestamp: 1 }],
			isSplitTurn: false,
			tokensBefore: 20_000,
			previousSummary: "earlier summary",
			fileOps: createFileOps(),
			settings: {
				...DEFAULT_COMPACTION_SETTINGS,
				reserveTokens: 10_000,
				remoteEnabled: true,
				remoteEndpoint: "https://compaction.example.test/summarize",
			},
		};
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");

		const pending = compact(preparation, model, "test-key", undefined, undefined, {
			beforeDispatch: hold,
			fetch: async input => {
				sent.push(String(input));
				return Response.json({ summary: "summary" });
			},
		});
		await settle();
		expect({ sent, awaited: state.awaited }).toEqual({ sent: [], awaited: 1 });

		open();
		await pending;
		expect(sent).toEqual(["https://compaction.example.test/summarize"]);
	});

	// Failure mode: a compaction whose hold refuses its V2 send is taken for a V2 failure and falls back to V1 (and
	// from there to a local summary), asking the hold again and sending the refused compaction another way.
	test("compact() ends on a hold's refusal of its V2 send, with no V1 or local fallback", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "kept",
			messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [{ role: "user", content: "recent turn", timestamp: 2 }],
			isSplitTurn: false,
			tokensBefore: 100_000,
			fileOps: createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: true },
		};
		const model = buildModel({
			id: "gpt-5",
			name: "GPT-5",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 128_000,
			remoteCompaction: { enabled: true, v2StreamingEnabled: true },
		}) as Model<"openai-responses">;
		const refusal = new RangeError("Memory changed before this request could be sent.");
		const hold = vi.fn(() => {
			throw refusal;
		});
		const fetch = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));

		const outcome = await compact(preparation, model, "test-key", undefined, undefined, {
			beforeDispatch: hold,
			fetch,
		}).catch((error: unknown) => error);

		expect(hold).toHaveBeenCalledTimes(1);
		expect(fetch).not.toHaveBeenCalled();
		expect(outcome).toBe(refusal);
	});

	/** A compaction of one long-history turn, sent by `method` alone or by it first. */
	function refusalCompaction(method: "V2" | "V1" | "Anthropic native"): {
		preparation: CompactionPreparation;
		model: Model;
	} {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "kept",
			messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [{ role: "user", content: "recent turn", timestamp: 2 }],
			isSplitTurn: false,
			tokensBefore: 100_000,
			fileOps: createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: method === "V2" },
		};
		if (method === "Anthropic native") {
			const model = buildModel({
				id: "claude-fable-5",
				name: "Claude Fable 5",
				api: "anthropic-messages",
				provider: "anthropic",
				baseUrl: "https://api.anthropic.com",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			}) as Model<"anthropic-messages">;
			return { preparation, model };
		}
		const model = buildModel({
			id: "gpt-5",
			name: "GPT-5",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 128_000,
			remoteCompaction: { enabled: true, v2StreamingEnabled: method === "V2" },
		}) as Model<"openai-responses">;
		return { preparation, model };
	}

	// Failure mode: a hold may refuse with any value. A compaction whose hold refuses the first send of its method
	// with a string takes the refusal for that method's failure: it falls back to the next method (V1, a local
	// summary) or retries the summary, asking the hold again each time, instead of ending with the refusal. A local
	// summary's retries back off for real, hence the timeout.
	test.each(["V2", "V1", "Anthropic native"] as const)(
		"compact() ends on a hold's string refusal of its %s send, with no fallback or retry",
		async method => {
			const { preparation, model } = refusalCompaction(method);
			const refusal = "service unavailable";
			const hold = vi.fn(() => {
				throw refusal;
			});
			const fetch = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));

			const outcome = await compact(preparation, model, "test-key", undefined, undefined, {
				beforeDispatch: hold,
				fetch,
			}).catch((error: unknown) => error);

			expect({ holdsAsked: hold.mock.calls.length, sends: fetch.mock.calls.length }).toEqual({
				holdsAsked: 1,
				sends: 0,
			});
			expect(outcome).toBe(refusal);
		},
		60_000,
	);

	/** A hold a transport fetch the caller built keeps: it refuses its first ask with `refusal` and admits every later one. */
	function retainedHold(refusal: unknown): { state: { asked: number }; hold: () => void } {
		const state = { asked: 0 };
		return {
			state,
			hold: () => {
				state.asked += 1;
				if (state.asked === 1) throw refusal;
			},
		};
	}

	// Failure mode: a compaction whose `fetch` is a transport stamped with a caller's hold, and which brings no hold of
	// its own, builds no fence, so the retained hold's refusal of the method's send is recorded nowhere. V2 takes it for
	// that method's failure and falls back to V1, which the hold then admits; V1 ends as a native compaction failure
	// instead of the refusal. Only the request's record, which keeps any value, can tell the refusal from a failure.
	test.each([
		["V2", "an Error", new RangeError("Memory changed before this request could be sent.")],
		["V2", "a string", "service unavailable"],
		["V2", "undefined", undefined],
		["V1", "an Error", new RangeError("Memory changed before this request could be sent.")],
		["V1", "a string", "service unavailable"],
		["V1", "undefined", undefined],
	] as const)(
		"compact() ends on its stamped transport's retained hold refusing its %s send once with %s",
		async (method, _kind, refusal) => {
			const { preparation, model } = refusalCompaction(method);
			const retained = retainedHold(refusal);
			const base = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));

			const outcome = await compact(preparation, model, "test-key", undefined, undefined, {
				fetch: transportFetch(model, base, retained.hold),
			}).catch((error: unknown) => error);

			expect({ holdsAsked: retained.state.asked, sends: base.mock.calls.length }).toEqual({
				holdsAsked: 1,
				sends: 0,
			});
			expect(outcome).toBe(refusal);
		},
		60_000,
	);

	// A real transport hold records refusal before the credential wrapper settles. Project that lower result as an
	// abort, then check that both the whole-history boundary and the method fallback restore their own record first.
	test.each([
		["V2", "an Error", "refusal first", new Error("401 Unauthorized")],
		["V2", "a string", "refusal first", "service unavailable"],
		["V2", "undefined", "refusal first", undefined],
		["V2", "a string", "cancellation first (control)", "service unavailable"],
		["V1", "an Error", "refusal first", new Error("401 Unauthorized")],
		["V1", "a string", "refusal first", "service unavailable"],
		["V1", "undefined", "refusal first", undefined],
		["V1", "a string", "cancellation first (control)", "service unavailable"],
	] as const)(
		"restores the %s wrapper's %s when %s despite a lower abort projection",
		async (method, _kind, order, refusal) => {
			const { preparation, model } = refusalCompaction(method);
			const controller = new AbortController();
			const reached = Promise.withResolvers<void>();
			const rejectHold = Promise.withResolvers<void>();
			const producerSettled = Promise.withResolvers<void>();
			const project = Promise.withResolvers<void>();
			const projected = new DOMException("lower credential wrapper aborted", "AbortError");
			const authenticate = authRetry.withAuth;
			vi.spyOn(authRetry, "withAuth").mockImplementation(async function <T>(
				key: Parameters<typeof authRetry.withAuth>[0],
				attempt: (key: string) => Promise<T>,
				options?: Parameters<typeof authRetry.withAuth>[2],
			): Promise<T> {
				try {
					return await authenticate(key, attempt, options);
				} catch {
					producerSettled.resolve();
					await project.promise;
					throw projected;
				}
			});
			const fetch = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));
			const pending = compact(preparation, model, "test-key", undefined, controller.signal, {
				fetch,
				beforeDispatch: () => {
					reached.resolve();
					return rejectHold.promise;
				},
			}).then(
				() => "compacted",
				(error: unknown) => error,
			);
			try {
				await reached.promise;
				const refusalFirst = order === "refusal first";
				if (!refusalFirst) controller.abort(new Error("caller stopped before refusal"));
				rejectHold.reject(refusal);
				await producerSettled.promise;
				if (refusalFirst) controller.abort(new Error("caller stopped after refusal"));
				project.resolve();
				expect(await pending).toBe(refusalFirst ? refusal : projected);
				expect(fetch).not.toHaveBeenCalled();
			} finally {
				rejectHold.reject(refusal);
				project.resolve();
			}
		},
	);

	/** A completion held before or after recording its refusal, then projected as an abort by a lower layer. */
	function abortingCompletion(refusal: unknown, recordFirst: boolean) {
		const state = {
			completions: 0,
			reached: Promise.withResolvers<void>(),
			settle: Promise.withResolvers<void>(),
		};
		const completeImpl = async (
			_model: Model,
			_context: unknown,
			options: { onDispatchRefusal?: (error: unknown) => void },
		): Promise<never> => {
			state.completions++;
			if (recordFirst) options.onDispatchRefusal?.(refusal);
			state.reached.resolve();
			await state.settle.promise;
			if (!recordFirst) options.onDispatchRefusal?.(refusal);
			throw new DOMException("Anthropic compaction aborted", "AbortError");
		};
		return { state, completeImpl };
	}

	// Failure mode: the compaction's hold refusal of its provider-native send is recorded, and the caller aborts before
	// compact() reads the method's failure, which a lower layer made an AbortError: compact() reads the caller's
	// cancellation first and ends with that AbortError instead of the refused value that came first.
	test.each([
		["an Error", new RangeError("Memory changed before this request could be sent.")],
		["a string", "service unavailable"],
		["undefined", undefined],
	] as const)(
		"compact() ends on an Anthropic native refusal of %s recorded before the caller aborted",
		async (_kind, refusal) => {
			const { preparation, model } = refusalCompaction("Anthropic native");
			const controller = new AbortController();
			const { state, completeImpl } = abortingCompletion(refusal, true);
			const fetch = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));

			const pending = compact(preparation, model, "test-key", undefined, controller.signal, {
				fetch,
				completeImpl,
				oneshotRetry: false,
			}).then(
				() => "compacted",
				(error: unknown) => error,
			);
			await state.reached.promise;
			controller.abort(new Error("caller stopped"));
			state.settle.resolve();
			const outcome = await pending;

			expect({ completions: state.completions, sends: fetch.mock.calls.length }).toEqual({
				completions: 1,
				sends: 0,
			});
			expect(outcome).toBe(refusal);
		},
	);

	// Cancellation twin (control): the caller aborts first and the refusal comes after. That is a cancellation: the
	// compaction records nothing and ends on the AbortError, with no fallback.
	test("compact() keeps an Anthropic native compaction the caller aborted before its refusal a cancellation", async () => {
		const { preparation, model } = refusalCompaction("Anthropic native");
		const controller = new AbortController();
		const { state, completeImpl } = abortingCompletion("service unavailable", false);
		const fetch = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));

		const pending = compact(preparation, model, "test-key", undefined, controller.signal, {
			fetch,
			completeImpl,
			oneshotRetry: false,
		}).then(
			() => "compacted",
			(error: unknown) => error,
		);
		await state.reached.promise;
		controller.abort(new Error("caller stopped"));
		state.settle.resolve();
		const outcome = await pending;

		expect({ completions: state.completions, sends: fetch.mock.calls.length }).toEqual({ completions: 1, sends: 0 });
		expect(outcome).toMatchObject({ name: "AbortError" });
	});

	// Failure mode: the remote-endpoint summary's stamped transport refuses its send once with a value reading like a
	// revoked credential; with no fence, nothing records it, and the summary resolves another key and is sent again,
	// which the retained hold then admits.
	test.each([
		["an Error", new Error("Request failed with status 401: held and refused")],
		["a string", "Request failed with status 401: held and refused"],
	] as const)(
		"compact() asks for no other key when its stamped transport's retained hold refuses the remote-endpoint summary with %s",
		async (_kind, refusal) => {
			const preparation: CompactionPreparation = {
				firstKeptEntryId: "kept",
				messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
				turnPrefixMessages: [],
				recentMessages: [{ role: "user", content: "recent turn", timestamp: 2 }],
				isSplitTurn: false,
				tokensBefore: 20_000,
				previousSummary: "earlier summary",
				fileOps: createFileOps(),
				settings: {
					...DEFAULT_COMPACTION_SETTINGS,
					reserveTokens: 10_000,
					remoteEnabled: true,
					remoteEndpoint: "https://compaction.example.test/summarize",
				},
			};
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
			const resolved: unknown[] = [];
			const retained = retainedHold(refusal);
			const base = vi.fn<FetchImpl>(async () => Response.json({ summary: "summary" }));

			const outcome = await compact(
				preparation,
				model,
				async ctx => {
					resolved.push(ctx.error);
					return `key-${resolved.length}`;
				},
				undefined,
				undefined,
				{ fetch: transportFetch(model, base, retained.hold) },
			).catch((error: unknown) => error);

			expect({ keys: resolved.length, holdsAsked: retained.state.asked, sends: base.mock.calls.length }).toEqual({
				keys: 1,
				holdsAsked: 1,
				sends: 0,
			});
			expect(outcome).toBe(refusal);
		},
	);

	// Failure mode: a hold's refusal of a compaction's send that reads like a revoked credential, an Error's message
	// or a string alike, is taken for an auth failure: the compaction resolves another key and sends again, asking the
	// hold again, instead of ending with the refusal.
	test.each([
		["an Error", new Error("Request failed with status 401: held and refused")],
		["a string", "Request failed with status 401: held and refused"],
	] as const)(
		"compact() asks for no other key when its hold refuses its V2 send with %s reading like a 401",
		async (_kind, refusal) => {
			const { preparation, model } = refusalCompaction("V2");
			const resolved: unknown[] = [];
			const hold = vi.fn(() => {
				throw refusal;
			});
			const fetch = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));

			const outcome = await compact(
				preparation,
				model,
				async ctx => {
					resolved.push(ctx.error);
					return `key-${resolved.length}`;
				},
				undefined,
				undefined,
				{ beforeDispatch: hold, fetch },
			).catch((error: unknown) => error);

			expect({ keys: resolved.length, holdsAsked: hold.mock.calls.length, sends: fetch.mock.calls.length }).toEqual({
				keys: 1,
				holdsAsked: 1,
				sends: 0,
			});
			expect(outcome).toBe(refusal);
		},
	);

	// A provider's own 401 is still an auth failure: the compaction sends again with the next key.
	test("compact() sends its V2 compaction again with the next key after a provider 401", async () => {
		const { preparation, model } = refusalCompaction("V2");
		let resolved = 0;
		const authorizations: string[] = [];
		const fetch = vi.fn<FetchImpl>(async (_input, init) => {
			authorizations.push(new Headers(init?.headers).get("authorization") ?? "");
			if (authorizations.length === 1) {
				return new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), { status: 401 });
			}
			return sseResponse([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: "enc_123" },
				},
				{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
			]);
		});

		await compact(
			preparation,
			model,
			async () => {
				resolved += 1;
				return `key-${resolved}`;
			},
			undefined,
			undefined,
			{ beforeDispatch: () => {}, fetch },
		);

		expect(authorizations).toEqual(["Bearer key-1", "Bearer key-2"]);
	});

	// Failure mode: a hold's refusal of a remote-endpoint summary that reads like a revoked credential, an Error's
	// message or a string alike, is taken for an auth failure: the summary (the history's, or the short one of the
	// kept turns) resolves another key and is sent again, asking the hold again, instead of ending on the refusal.
	test.each([
		["history", "an Error", new Error("Request failed with status 401: held and refused")],
		["history", "a string", "Request failed with status 401: held and refused"],
		["short", "an Error", new Error("Request failed with status 401: held and refused")],
		["short", "a string", "Request failed with status 401: held and refused"],
	] as const)(
		"compact() asks for no other key when its hold refuses the %s remote-endpoint summary with %s reading like a 401",
		async (summary, _kind, refusal) => {
			const preparation: CompactionPreparation = {
				firstKeptEntryId: "kept",
				// With no history to summarize, the previous summary stands and only the short summary is sent.
				messagesToSummarize: summary === "history" ? [{ role: "user", content: "long history", timestamp: 1 }] : [],
				turnPrefixMessages: [],
				recentMessages: [{ role: "user", content: "recent turn", timestamp: 2 }],
				isSplitTurn: false,
				tokensBefore: 20_000,
				previousSummary: "earlier summary",
				fileOps: createFileOps(),
				settings: {
					...DEFAULT_COMPACTION_SETTINGS,
					reserveTokens: 10_000,
					remoteEnabled: true,
					remoteEndpoint: "https://compaction.example.test/summarize",
				},
			};
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
			const resolved: unknown[] = [];
			const hold = vi.fn(() => {
				throw refusal;
			});
			const fetch = vi.fn<FetchImpl>(async () => Response.json({ summary: "summary" }));

			const outcome = await compact(
				preparation,
				model,
				async ctx => {
					resolved.push(ctx.error);
					return `key-${resolved.length}`;
				},
				undefined,
				undefined,
				{ beforeDispatch: hold, fetch },
			).catch((error: unknown) => error);

			expect({ keys: resolved.length, holdsAsked: hold.mock.calls.length, sends: fetch.mock.calls.length }).toEqual({
				keys: 1,
				holdsAsked: 1,
				sends: 0,
			});
			// The history's summary ends the compaction on the refusal; a short summary that is not sent is left out.
			if (summary === "history") {
				expect(outcome).toBe(refusal);
			} else {
				expect(outcome).toMatchObject({ summary: expect.stringContaining("earlier summary") });
				expect(outcome).not.toHaveProperty("shortSummary");
			}
		},
	);

	// Failure mode: a hold's refusal of a compaction's send that reads like a context overflow, an Error's message or a
	// string alike, is taken for the history overflowing the window: the compaction sends the history before its kept
	// tail instead, asking the hold again, rather than ending with the refusal.
	test.each([
		["an Error", new Error("prompt is too long: held and refused")],
		["a string", "prompt is too long: held and refused"],
	] as const)(
		"compact() sends no pre-tail history when its hold refuses its V2 send with %s reading like a context overflow",
		async (_kind, refusal) => {
			const { preparation, model } = refusalCompaction("V2");
			const hold = vi.fn(() => {
				throw refusal;
			});
			const fetch = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));

			const outcome = await compact(
				{ ...preparation, lastSummarizedEntryId: "summarized" },
				model,
				"test-key",
				undefined,
				undefined,
				{ beforeDispatch: hold, fetch },
			).catch((error: unknown) => error);

			expect({ holdsAsked: hold.mock.calls.length, sends: fetch.mock.calls.length }).toEqual({
				holdsAsked: 1,
				sends: 0,
			});
			expect(outcome).toBe(refusal);
		},
	);

	// A provider's own context overflow is still the history overflowing the window: the compaction sends the history
	// before its kept tail instead.
	test("compact() sends its V2 compaction again without the kept tail after a provider's context overflow", async () => {
		const { preparation, model } = refusalCompaction("V2");
		const bodies: string[] = [];
		const fetch = vi.fn<FetchImpl>(async (_input, init) => {
			bodies.push(String(init?.body));
			if (bodies.length === 1) {
				return new Response(
					JSON.stringify({
						error: {
							message: "Your input exceeds the context window of this model.",
							code: "context_length_exceeded",
						},
					}),
					{ status: 400 },
				);
			}
			return sseResponse([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: "enc_123" },
				},
				{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
			]);
		});

		await compact({ ...preparation, lastSummarizedEntryId: "summarized" }, model, "test-key", undefined, undefined, {
			beforeDispatch: () => {},
			fetch,
		});

		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toContain("recent turn");
		expect(bodies[1]).not.toContain("recent turn");
	});

	test("requestRemoteCompaction holds before its fetch", async () => {
		const { state, hold, open } = gate();
		let sent = 0;
		const pending = requestRemoteCompaction(
			"https://compaction.example.test/summarize",
			{ systemPrompt: "summarize", prompt: "<conversation>hello</conversation>", maxTokens: 1024 },
			undefined,
			{
				model: openAiModel,
				beforeDispatch: hold,
				fetch: async () => {
					sent++;
					return Response.json({ summary: "summary" });
				},
			},
		);
		await settle();
		expect({ sent, awaited: state.awaited }).toEqual({ sent: 0, awaited: 1 });

		open();
		expect(await pending).toEqual({ summary: "summary" });
		expect(sent).toBe(1);
	});

	test("requestOpenAiRemoteCompaction (V1) holds before its fetch", async () => {
		const { state, hold, open } = gate();
		let sent = 0;
		const fetch: FetchImpl = async () => {
			sent++;
			return Response.json({ output: [{ type: "compaction_summary", summary: "compact" }] });
		};
		const pending = requestOpenAiRemoteCompaction(openAiModel, "test-key", [userItem], "compact", undefined, {
			fetch,
			beforeDispatch: hold,
		});
		await settle();
		expect({ sent, awaited: state.awaited }).toEqual({ sent: 0, awaited: 1 });

		open();
		await pending;
		expect(sent).toBe(1);
	});

	test("requestCompactionV2Streaming holds each attempt before its fetch", async () => {
		const { state, hold, open } = gate();
		let sent = 0;
		const request = buildCompactionV2Request(openAiModel, [userItem], "instructions", { sessionId: "session-1" });
		const fetch: FetchImpl = async () => {
			sent++;
			return sseResponse([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: "enc_123" },
				},
				{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
			]);
		};
		const pending = requestCompactionV2Streaming(openAiModel, "test-key", request, undefined, {
			fetch,
			beforeDispatch: hold,
		});
		await settle();
		expect({ sent, awaited: state.awaited }).toEqual({ sent: 0, awaited: 1 });

		open();
		await pending;
		expect(sent).toBe(1);
	});

	// Failure mode: a native Codex compaction whose hold refuses its send with a message that reads like a dropped
	// socket is taken for a transient failure: the compaction backs off and asks the hold again instead of failing
	// with the refusal.
	test("requestCompactionV2Streaming never retries a native Codex compaction its hold refused at the send", async () => {
		vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
		const request = buildCompactionV2Request(codexModel, [userItem], "instructions", { sessionId: "session-1" });
		// A send that does go out ends before `response.completed`, which the compaction reads as transient.
		const fetch = vi.fn<FetchImpl>(async () =>
			sseResponse([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: "enc_123" },
				},
			]),
		);
		const refusal = new RangeError("socket hang up");
		// The attempt is admitted; its send is refused.
		let asked = 0;
		const hold = vi.fn(() => {
			asked += 1;
			if (asked > 1) throw refusal;
		});
		const retryWait = vi.fn(async () => {});

		const outcome = await requestCompactionV2Streaming(codexModel, codexToken, request, undefined, {
			fetch,
			beforeDispatch: hold,
			retryWait,
		}).catch((error: unknown) => error);

		expect(retryWait).not.toHaveBeenCalled();
		expect(hold).toHaveBeenCalledTimes(2);
		expect(fetch).not.toHaveBeenCalled();
		expect(outcome).toBe(refusal);
	});

	// Failure mode: a hold may reject with any value. One that refuses a native Codex compaction's send with a string
	// reading like an outage, or with an object that is not an Error, is not taken for its refusal: the SSE loop and the
	// compaction back off and send again, asking the hold each time, or the compaction fails with an Error made from the
	// value instead of the value. Each transport, a WebSocket or another SSE attempt included, asks the hold at its send,
	// so a hold asked only by the admitted attempt and the refused send proves none was tried.
	test.each([
		["a string", "service unavailable"],
		["an object that is not an Error", { refused: "service unavailable" }],
	] as const)(
		"requestCompactionV2Streaming ends a native Codex compaction on its hold's refusal with %s, unretried",
		async (_kind, refusal) => {
			vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
			const request = buildCompactionV2Request(codexModel, [userItem], "instructions", { sessionId: "session-1" });
			const fetch = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));
			// The attempt is admitted; its send's hold rejects.
			let asked = 0;
			const hold = vi.fn(async () => {
				asked += 1;
				if (asked > 1) throw refusal;
			});
			const retryWait = vi.fn(async () => {});

			const outcome = await requestCompactionV2Streaming(codexModel, codexToken, request, undefined, {
				fetch,
				beforeDispatch: hold,
				retryWait,
			}).catch((error: unknown) => error);

			expect({
				backoffs: retryWait.mock.calls.length,
				holdsAsked: hold.mock.calls.length,
				sends: fetch.mock.calls.length,
			}).toEqual({ backoffs: 0, holdsAsked: 2, sends: 0 });
			expect(outcome).toBe(refusal);
		},
		// A regression's SSE loop backs off with real delays before the compaction's, hence the timeout.
		60_000,
	);

	// Failure mode: a native Codex compaction whose `fetch` is a transport stamped with a caller's hold, with no hold of
	// the call's own, has no fence at the Codex transport or the compaction: the retained hold's refusal of the SSE send,
	// reading like a dropped socket or an outage, is taken for a transient failure, and the compaction sends again, which
	// the hold then admits; refused with `undefined`, it fails with an Error made of it instead.
	test.each([
		["an Error", new RangeError("socket hang up")],
		["a string", "service unavailable"],
		["undefined", undefined],
	] as const)(
		"requestCompactionV2Streaming ends a native Codex compaction its stamped transport's retained hold refuses once with %s",
		async (_kind, refusal) => {
			vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
			const request = buildCompactionV2Request(codexModel, [userItem], "instructions", { sessionId: "session-1" });
			const retained = retainedHold(refusal);
			const base = vi.fn<FetchImpl>(async () => new Response("unexpected", { status: 500 }));
			const retryWait = vi.fn(async () => {});

			const outcome = await requestCompactionV2Streaming(codexModel, codexToken, request, undefined, {
				fetch: transportFetch(codexModel, base, retained.hold),
				retryWait,
			}).catch((error: unknown) => error);

			expect({
				backoffs: retryWait.mock.calls.length,
				holdsAsked: retained.state.asked,
				sends: base.mock.calls.length,
			}).toEqual({ backoffs: 0, holdsAsked: 1, sends: 0 });
			expect(outcome).toBe(refusal);
		},
		60_000,
	);

	// The remote requests bound the provider with a timeout. Armed before the
	// hold, a pause longer than it would fail the compaction instead of sending
	// it on resume; the hold therefore runs on the caller's signal alone.
	test("a held remote request is not failed by its own timeout", async () => {
		const { state, hold, open } = gate();
		let sent = 0;
		let sentWhileHeld = 0;
		let opened = false;
		const pending = requestRemoteCompaction(
			"https://compaction.example.test/summarize",
			{ systemPrompt: "summarize", prompt: "hello", maxTokens: 1024 },
			undefined,
			{
				timeoutMs: 20,
				model: openAiModel,
				beforeDispatch: hold,
				fetch: async (_input, init) => {
					sent++;
					if (state.awaited === 0 || !opened) sentWhileHeld++;
					expect(init?.signal?.aborted).toBe(false);
					return Response.json({ summary: "summary" });
				},
			},
		);
		// `AbortSignal.timeout` runs on the platform clock, which fake timers do
		// not drive, so the hold has to outlast a real (short) timeout.
		await Bun.sleep(60);
		opened = true;
		open();
		expect(await pending).toEqual({ summary: "summary" });
		expect({ sent, sentWhileHeld }).toEqual({ sent: 1, sentWhileHeld: 0 });
	});

	test("an abort on the caller's signal ends the hold without sending", async () => {
		const { hold } = gate();
		let sent = 0;
		const abort = new AbortController();
		const pending = requestRemoteCompaction(
			"https://compaction.example.test/summarize",
			{ systemPrompt: "summarize", prompt: "hello", maxTokens: 1024 },
			abort.signal,
			{
				model: openAiModel,
				beforeDispatch: hold,
				fetch: async () => {
					sent++;
					return Response.json({ summary: "summary" });
				},
			},
		);
		await settle();
		abort.abort(new Error("cancelled while held"));
		await expect(pending).rejects.toThrow("cancelled while held");
		expect(sent).toBe(0);
	});
});
