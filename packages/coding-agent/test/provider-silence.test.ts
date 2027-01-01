import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { compact, type CompactionPreparation, DEFAULT_COMPACTION_SETTINGS } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ProviderSilence } from "@oh-my-pi/pi-coding-agent/session/compaction/provider-silence";
import { assistantMessage, sonnet } from "./helpers/agent-session-setup";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** Lets `ms` pass on the fake clock, a second at a time, and what waits for each second run. */
async function pass(ms: number): Promise<void> {
	for (let passed = 0; passed <= ms; passed += SECOND) {
		for (let i = 0; i < 10; i++) await Promise.resolve();
		if (passed < ms) vi.advanceTimersByTime(SECOND);
	}
}

function bundled(provider: "anthropic" | "inception", id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
	return model;
}

describe("the time without an answer", () => {
	const haiku = bundled("anthropic", "claude-haiku-4-5");
	let silence: ProviderSilence;

	beforeEach(() => {
		vi.useFakeTimers();
		silence = new ProviderSilence(Settings.isolated({}));
	});

	afterEach(() => {
		// The gate belongs to the process: a later test must not find it engaged.
		agentPauseGate.resume();
		vi.useRealTimers();
	});

	/** One request to `model` that fails with `error` after `ms`, with its headers at once or never. */
	function failing(model: Model, ms: number, error: string, headers = false): Promise<AssistantMessage> {
		return silence.complete(model, {}, async options => {
			await options.beforeDispatch?.();
			if (headers) await options.onResponse?.({ status: 200, headers: {} });
			await Bun.sleep(ms);
			return assistantMessage("", { stopReason: "error", errorMessage: error });
		});
	}

	it("counts the time of two requests at once a single time", async () => {
		const both = Promise.all([
			failing(sonnet(), 190 * SECOND, "Overloaded", true),
			failing(haiku, 190 * SECOND, "Overloaded", true),
		]);
		await pass(200 * SECOND);
		await both;
		expect(silence.over).toBe(false);
	});

	it("counts two requests in a row that send headers and then fail", async () => {
		for (let i = 0; i < 2; i++) {
			const request = failing(sonnet(), 190 * SECOND, "Overloaded", true);
			await pass(190 * SECOND);
			await request;
		}
		expect(silence.over).toBe(true);
	});

	it("counts on when a silent request is cancelled", async () => {
		// A split summary: when the one request fails, the other is cancelled.
		for (let i = 0; i < 2; i++) {
			const cancel = new AbortController();
			const cancelled = silence.complete(haiku, { signal: cancel.signal }, async options => {
				await options.beforeDispatch?.();
				await new Promise(resolve => options.signal?.addEventListener("abort", resolve, { once: true }));
				return assistantMessage("", { stopReason: "aborted", errorMessage: "Request was aborted" });
			});
			const failed = failing(sonnet(), 190 * SECOND, "Overloaded");
			await pass(190 * SECOND);
			await failed;
			cancel.abort();
			await cancelled;
		}
		expect(silence.over).toBe(true);
	});

	it("tells which of two requests at once its provider repeated", async () => {
		const repeated = silence.complete(sonnet(), {}, async options => {
			await options.beforeDispatch?.();
			options.onProviderRetry?.({ at: 0, attempt: 1, delayMs: 0, reason: "connection reset" });
			await Bun.sleep(2 * SECOND);
			return assistantMessage("", { stopReason: "error", errorMessage: "connection reset" });
		});
		const sentOnce = failing(haiku, SECOND, "stream ended before message_stop");
		await pass(3 * SECOND);
		const { providerRetried } = silence.retryOptions();
		expect(providerRetried(await sentOnce)).toBe(false);
		expect(providerRetried(await repeated)).toBe(true);
	});

	it("does not take a gateway's own timeout after its headers for a silent model", async () => {
		const first = failing(sonnet(), 61 * SECOND, "api_error: upstream request timed out", true);
		await pass(61 * SECOND);
		await first;
		let asked = false;
		await silence.complete(sonnet(), {}, async () => {
			asked = true;
			return assistantMessage("ok");
		});
		expect(asked).toBe(true);
	});

	it("does not ask a model again that sent its headers and then nothing for a whole request", async () => {
		const first = failing(sonnet(), 300 * SECOND, "timed out while waiting for the first event", true);
		await pass(300 * SECOND);
		await first;
		await expect(silence.complete(sonnet(), {}, async () => assistantMessage("ok"))).rejects.toThrow("timed out");
	});

	it("allows a model the silence its catalog entry allows", async () => {
		// Mercury 3 may take ten minutes to its first event.
		const request = failing(bundled("inception", "mercury-3"), 9.5 * MINUTE, "Overloaded");
		await pass(9.5 * MINUTE);
		await request;
		expect(silence.over).toBe(false);
	});

	it("counts no process pause while a pause between two attempts runs", async () => {
		const work = silence.bound(new AbortController().signal, async (_signal, request) => {
			request.sent();
			await Bun.sleep(20 * MINUTE);
		});
		await pass(MINUTE);
		agentPauseGate.pause();
		await pass(15 * MINUTE);
		agentPauseGate.resume();
		await pass(4 * MINUTE);
		await work;
		expect(silence.over).toBe(false);
	});

	it("lets a remote compaction go on while its answer comes in, and ends one that stays silent", async () => {
		const model = {
			...bundled("anthropic", "claude-haiku-4-5"),
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://compact.test/v1",
			remoteCompaction: { enabled: true, v2StreamingEnabled: true },
		} as Model;
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "kept",
			messagesToSummarize: [{ role: "user", content: "history", timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [{ role: "user", content: "recent", timestamp: 2 }],
			isSplitTurn: false,
			tokensBefore: 10_000,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: true },
		};
		/**
		 * The first request fails after 3 minutes. If the provider `answers`, each later one streams a piece every 20 s for
		 * 4 minutes; the second is then cut, and the third completes.
		 */
		const run = (answers: boolean) => {
			let requests = 0;
			return silence.bound(new AbortController().signal, (signal, request) =>
				compact(preparation, model, "key", undefined, signal, {
					beforeDispatch: request.sent,
					onRemoteAnswer: request.answered,
					completeImpl: async () => {
						throw new Error("no local summary in this test");
					},
					oneshotRetry: false,
					fetch: async (_input, init) => {
						init?.signal?.throwIfAborted();
						const { promise: aborted, reject } = Promise.withResolvers<never>();
						init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
						// Each attempt has a limit of its own, which passes after it ended too.
						aborted.catch(() => {});
						if (++requests === 1) {
							await Promise.race([aborted, Bun.sleep(3 * MINUTE)]);
							return Response.json({ error: { message: "upstream is down" } }, { status: 503 });
						}
						if (!answers) return aborted;
						const send = (event: Record<string, unknown>) =>
							new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
						return new Response(
							new ReadableStream<Uint8Array>({
								async start(controller) {
									init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
									for (let i = 0; i < 12; i++) {
										await Bun.sleep(20 * SECOND);
										controller.enqueue(send({ type: "response.in_progress" }));
									}
									if (requests > 2) {
										const item = { type: "compaction", encrypted_content: "enc" };
										controller.enqueue(send({ type: "response.output_item.done", output_index: 0, item }));
										controller.enqueue(send({ type: "response.completed" }));
									}
									controller.close();
								},
							}),
							{ headers: { "content-type": "text/event-stream" } },
						);
					},
				}),
			);
		};
		const answered = run(true).then(
			() => "compacted",
			(error: unknown) => String(error),
		);
		await pass(12 * MINUTE);
		expect(await answered).toBe("compacted");

		silence = new ProviderSilence(Settings.isolated({}));
		const silent = run(false).then(
			() => "compacted",
			(error: unknown) => String(error),
		);
		// The request goes out some steps of the clock after the compaction starts.
		await pass(6 * MINUTE + 10 * SECOND);
		expect(silence.over).toBe(true);
		expect(await silent).toContain("No model provider answered for 6m");
	});

	it.each([
		["counts on when a turn's silent request is cancelled", false],
		["counts anew when a turn's request is cancelled after its answer began", true],
	])("%s", async (_name, answers) => {
		/** A request of a turn with a limit of 2 minutes, which ends when its signal does. */
		const ask = async (cancel: AbortSignal, begins: boolean) =>
			silence.stream({ signal: cancel }, 2 * MINUTE, options => {
				const stream = new AssistantMessageEventStream();
				const reply = assistantMessage("", { stopReason: "aborted", errorMessage: "Request was aborted" });
				void options.beforeDispatch?.();
				if (begins) stream.push({ type: "text_delta", contentIndex: 0, delta: "word", partial: reply });
				options.signal?.addEventListener("abort", () => {
					stream.push({ type: "error", reason: "aborted", error: reply });
				});
				return stream;
			});
		const cancel = new AbortController();
		const cancelled = await ask(cancel.signal, answers);
		await pass(90 * SECOND);
		cancel.abort();
		expect((await cancelled.result()).stopReason).toBe("aborted");
		await ask(new AbortController().signal, false);
		await pass(40 * SECOND);
		expect(silence.over).toBe(!answers);
	});
});
