/**
 * Contract: `AgentSession` emits a `queue_update` session event — the RPC-facing
 * `{ steering, followUp }` snapshot mirrored by `getQueuedMessages()` — whenever
 * the displayable steering/follow-up queue actually changes, and never repeats
 * an unchanged snapshot. The agent's queue mutators (enqueue, dequeue on
 * delivery, remove, clear/restore) all funnel through one internal signal;
 * these tests prove the externally observable coalescing contract that signal
 * produces, not the internal wiring.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold, StopReason } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { CodexSteerPump } from "@oh-my-pi/pi-ai/providers/openai-codex/live-steering";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

interface QueueSnapshot {
	steering: readonly string[];
	followUp: readonly string[];
	liveSteered: number;
}

describe("AgentSession queue_update events", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-queue-update-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	function createSession(
		responses: MockResponse[],
		followUpMode: "all" | "one-at-a-time" = "one-at-a-time",
		streamFn: StreamFn = createMockModel({ responses }).stream,
		options: { tools?: AgentTool[] } = {},
	) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const tools = options.tools ?? [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools },
			convertToLlm,
			streamFn,
			followUpMode,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
		return session;
	}

	function collectQueueUpdates(target: AgentSession): QueueSnapshot[] {
		const updates: QueueSnapshot[] = [];
		target.subscribe(event => {
			if (event.type === "queue_update")
				updates.push({
					steering: [...event.steering],
					followUp: [...event.followUp],
					liveSteered: event.liveSteered,
				});
		});
		return updates;
	}

	const CUSTOM_TYPE = "queue-update-custom";

	/** A user-authored, displayable custom prompt with no `details.__queueChipText`; its content is the chip. */
	function customPayload(text: string) {
		return {
			customType: CUSTOM_TYPE,
			content: text,
			display: true,
			details: { marker: text },
			attribution: "user" as const,
		};
	}

	/** Persisted occurrences of {@link customPayload}, in transcript order. */
	function customOccurrences(target: AgentSession): string[] {
		const occurrences: string[] = [];
		for (const entry of target.sessionManager.getBranch()) {
			if (entry.type !== "custom_message" || entry.customType !== CUSTOM_TYPE) continue;
			const content = entry.content;
			occurrences.push(
				typeof content === "string"
					? content
					: content.map(part => (part.type === "text" ? part.text : "[image]")).join(""),
			);
		}
		return occurrences;
	}

	/** First tool round parks in `execute`, keeping the session streaming while the test queues messages. */
	function gatedProbe(): { tool: AgentTool; firstRunStarted: Promise<void>; releaseFirstRun: () => void } {
		const firstRunStarted = Promise.withResolvers<void>();
		const releaseFirstRun = Promise.withResolvers<void>();
		let runs = 0;
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Gates the first tool round for deterministic queue assertions.",
			parameters: type({}),
			execute: async () => {
				const run = ++runs;
				if (run === 1) {
					firstRunStarted.resolve();
					await releaseFirstRun.promise;
				}
				return { content: [{ type: "text" as const, text: `probe ${run}` }] };
			},
		};
		return { tool, firstRunStarted: firstRunStarted.promise, releaseFirstRun: () => releaseFirstRun.resolve() };
	}

	/** Holds the next real preparation for `queue` after its claim is installed and before it commits. */
	function pauseNextPrepare(
		target: AgentSession,
		queue: "steering" | "followUp",
	): { started: Promise<void>; release: () => void } {
		const original = target.agent.prepareQueuedMessages;
		if (!original) throw new Error("Expected the session to install queued-message preparation");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		target.agent.prepareQueuedMessages = async (messages, signal, preparedQueue) => {
			if (!paused && preparedQueue === queue) {
				paused = true;
				started.resolve();
				await release.promise;
			}
			return original(messages, signal, preparedQueue);
		};
		return { started: started.promise, release: () => release.resolve() };
	}

	it("shows both queued follow-ups, then one after removal, then empty after delivery", async () => {
		const target = createSession([{ content: ["turn one"] }, { content: ["turn two"] }], "all");
		const updates = collectQueueUpdates(target);

		let streamingAtInject: boolean | undefined;
		let removedFirst: boolean | undefined;
		target.agent.setOnBeforeYield(async () => {
			if (streamingAtInject !== undefined) return;
			// The session is still mid-prompt here (the yield boundary of the first
			// turn), so both follow-ups are queued while genuinely streaming.
			streamingAtInject = target.isStreaming;
			await target.followUp("first");
			await target.followUp("second");
			removedFirst = target.removeQueuedMessage("first", "followUp");
		});

		await target.prompt("hello");

		expect(streamingAtInject).toBe(true);
		expect(removedFirst).toBe(true);
		// Enqueue both, then the removal, then the forced continuation turn
		// dequeuing "second" for delivery — each step is one distinct snapshot.
		expect(updates.map(update => update.followUp)).toEqual([["first"], ["first", "second"], ["second"], []]);
		expect(updates.every(update => update.steering.length === 0)).toBe(true);

		// get_state's RPC-facing snapshot is exactly the last emitted event.
		expect(target.getQueuedMessages()).toEqual(updates.at(-1)!);

		// No duplicate identical consecutive events.
		for (let i = 1; i < updates.length; i++) {
			expect(updates[i]).not.toEqual(updates[i - 1]);
		}
	});

	it("never re-emits when a mutation leaves the displayable queue unchanged", async () => {
		const target = createSession([{ content: ["turn one"] }]);
		const updates = collectQueueUpdates(target);

		await target.steer("kept");
		// Clearing an already-empty follow-up queue does not touch the
		// displayable snapshot (steering still holds "kept"); it must not emit.
		target.agent.clearFollowUpQueue();

		expect(updates).toEqual([{ steering: ["kept"], followUp: [], liveSteered: 0 }]);
	});

	it("satisfies the snapshot-string-removal invariant for every queued chip", async () => {
		const target = createSession([{ content: ["turn one"] }, { content: ["turn two"] }]);

		let snapshot: QueueSnapshot | undefined;
		const removed: boolean[] = [];
		let remaining: QueueSnapshot | undefined;
		target.agent.setOnBeforeYield(async () => {
			if (snapshot) return;
			// Queue while the turn is still running: an idle session delivers a
			// steer immediately, so nothing would stay queued to snapshot.
			await target.steer("steer one");
			await target.followUp("follow one");
			await target.followUp("follow two");
			const current = target.getQueuedMessages();
			snapshot = current;
			for (const text of current.steering) removed.push(target.removeQueuedMessage(text, "steering"));
			for (const text of current.followUp) removed.push(target.removeQueuedMessage(text, "followUp"));
			remaining = target.getQueuedMessages();
		});

		await target.prompt("hello");

		expect(snapshot).toEqual({ steering: ["steer one"], followUp: ["follow one", "follow two"], liveSteered: 0 });
		expect(removed).toEqual([true, true, true]);
		expect(remaining).toEqual({ steering: [], followUp: [], liveSteered: 0 });
	});

	it("keeps the queue snapshot truthful while a steer is claimed live", async () => {
		// The provider stream stays open and claims the steer through live
		// steering, like OpenAI Responses `response.steer` does. Moving the
		// message into the live-steered set changes the snapshot (it still
		// counts as pending input until it lands in the transcript or an
		// interrupt takes it back), so a queue_update must fire at the claim
		// and again when the interrupt path withdraws it — without those,
		// clients show an empty queue while the user's input is in flight,
		// then a stale entry after it is reclaimed.
		const streaming = Promise.withResolvers<void>();
		const claimed = Promise.withResolvers<void>();
		const target = createSession([], "one-at-a-time", async (_model, _context, options) => {
			const live = options?.liveSteering;
			const signal = options?.signal;
			if (!live || !signal) throw new Error("live steering was not offered");
			const stream = new AssistantMessageEventStream();
			signal.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
			streaming.resolve();
			await live.wait(signal);
			if (!(await live.claim(signal))) throw new Error("steer was not claimed");
			claimed.resolve();
			return stream;
		});
		const updates = collectQueueUpdates(target);
		const running = target.prompt("start");
		await streaming.promise;
		await target.steer("use tabs");
		await claimed.promise;

		const afterClaim = { steering: ["use tabs"], followUp: [], liveSteered: 1 };
		expect(target.getQueuedMessages()).toEqual(afterClaim);
		expect(updates.at(-1)).toEqual(afterClaim);

		// The interrupt path (Esc) is what takes a live-steered message back.
		expect(target.clearQueue({ forInterrupt: true }).steering.map(message => message.text)).toEqual(["use tabs"]);
		expect(updates.at(-1)).toEqual({ steering: [], followUp: [], liveSteered: 0 });
		await target.abort();
		await running;
	});

	it("emits the queue change when a live-steered message lands in the transcript", async () => {
		// The other half of the claim lifecycle: without an interrupt, the
		// finished turn records the steered message, so it stops counting as
		// pending input and queue listeners must hear that arrival too.
		const streaming = Promise.withResolvers<void>();
		const claimed = Promise.withResolvers<void>();
		const followUpStream = createMockModel({ responses: [{ content: ["answered"] }] }).stream;
		let calls = 0;
		const target = createSession([{ content: ["answered"] }], "all", async (model, context, options) => {
			// Later turns deliver the claimed steer as ordinary input.
			if (calls++ > 0) return followUpStream(model, context, options);
			const live = options?.liveSteering;
			const signal = options?.signal;
			if (!live || !signal) throw new Error("live steering was not offered");
			const stream = new AssistantMessageEventStream();
			streaming.resolve();
			await live.wait(signal);
			if (!(await live.claim(signal))) throw new Error("steer was not claimed");
			claimed.resolve();
			const partial = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "ok" }],
				timestamp: Date.now(),
				provider: "mock",
				model: "mock",
				api: "anthropic-messages",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
			};
			stream.push({ type: "start", partial });
			stream.push({ type: "done", reason: "stop", message: partial });
			return stream;
		});
		const updates = collectQueueUpdates(target);
		const running = target.prompt("start");
		await streaming.promise;
		await target.steer("use tabs");
		await claimed.promise;
		expect(target.getQueuedMessages()).toEqual({ steering: ["use tabs"], followUp: [], liveSteered: 1 });

		await running;

		// The transcript-arrival transition must be announced: the recorded
		// steer leaves the live-steered set (liveSteered back to 0) while the
		// visible queue is momentarily empty. This synthetic provider never
		// integrates the steer into its response, so the agent afterwards
		// restores it to the steering queue for a later turn — the arrival
		// notification itself is this test's contract, not that restore.
		expect(updates).toContainEqual({ steering: [], followUp: [], liveSteered: 0 });
		expect(target.getQueuedMessages().liveSteered).toBe(0);
	});

	it("drops a claimed custom steer from queue_update once preparation commits", async () => {
		const probe = gatedProbe();
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", name: "probe", arguments: {} }] },
				{ content: [{ type: "toolCall", name: "probe", arguments: {} }] },
				{ content: ["finished"] },
				{ content: ["answered follow-up"] },
			],
		});
		let callIndex = 0;
		const secondCallStarted = Promise.withResolvers<void>();
		const releaseSecondCall = Promise.withResolvers<void>();
		const streamFn: StreamFn = async (model, context, options) => {
			const index = callIndex++;
			if (index === 1) {
				secondCallStarted.resolve();
				await releaseSecondCall.promise;
			}
			return mock.stream(model, context, options);
		};
		const target = createSession([], "one-at-a-time", streamFn, { tools: [probe.tool] });
		const updates = collectQueueUpdates(target);
		const preparation = pauseNextPrepare(target, "steering");
		const running = target.prompt("start");
		try {
			await probe.firstRunStarted;
			await target.promptCustomMessage(customPayload("STEER_CUSTOM"), { streamingBehavior: "steer" });
			probe.releaseFirstRun();
			await preparation.started;

			// The claim counts as pending display input while preparation runs; the
			// last announced snapshot must include it, never the transient empty queue
			// from the dequeue that happened before the claim existed.
			expect(target.getQueuedMessages()).toEqual({ steering: ["STEER_CUSTOM"], followUp: [], liveSteered: 0 });
			expect(updates.at(-1)).toEqual(target.getQueuedMessages());

			// A different queue arriving mid-preparation must not freeze the claimed
			// steer into the announced snapshot after its delivery commits.
			await target.promptCustomMessage(customPayload("FOLLOW_CUSTOM"), { streamingBehavior: "followUp" });
			expect(updates.at(-1)).toEqual({
				steering: ["STEER_CUSTOM"],
				followUp: ["FOLLOW_CUSTOM"],
				liveSteered: 0,
			});

			preparation.release();
			await secondCallStarted.promise;

			// The steer is now delivered into the transcript, so it is no longer
			// pending input. The follow-up queued during preparation still is.
			expect(target.getQueuedMessages()).toEqual({ steering: [], followUp: ["FOLLOW_CUSTOM"], liveSteered: 0 });
			expect(updates.at(-1)).toEqual(target.getQueuedMessages());
			expect(updates.at(-1)!.steering).toEqual([]);

			releaseSecondCall.resolve();
			await running;

			expect(target.getQueuedMessages()).toEqual({ steering: [], followUp: [], liveSteered: 0 });
			expect(updates.at(-1)).toEqual(target.getQueuedMessages());
			expect(customOccurrences(target)).toEqual(["STEER_CUSTOM", "FOLLOW_CUSTOM"]);
		} finally {
			probe.releaseFirstRun();
			preparation.release();
			releaseSecondCall.resolve();
			await running.catch(() => {});
		}
	});

	describe("live steering a dispatch hold refused", () => {
		/** The user text of each user message, in order. */
		function userTexts(messages: readonly AgentMessage[]): string[] {
			const texts: string[] = [];
			for (const message of messages) {
				if (message.role !== "user") continue;
				const { content } = message;
				texts.push(
					typeof content === "string"
						? content
						: content.map(part => (part.type === "text" ? part.text : "")).join(""),
				);
			}
			return texts;
		}

		const occurrences = (texts: readonly string[], text: string) => texts.filter(each => each.includes(text)).length;

		function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
			return {
				role: "assistant",
				content,
				timestamp: Date.now(),
				provider: "mock",
				model: "mock",
				api: "anthropic-messages",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
			};
		}

		/** A dispatch hold that refuses its `at`-th ask once with `refusal` and admits every other ask. */
		function refusingOnce(at: 1 | 2, refusal: unknown): DispatchHold {
			let asked = 0;
			return () => {
				if (++asked === at) return Promise.reject(refusal);
			};
		}

		/**
		 * A session whose `steeredCall`-th provider call is the Codex provider's live steering in small: its response
		 * stays open while the Codex steering pump (`CodexSteerPump`) submits the call's live steering under `hold`, the
		 * request's dispatch hold. The pump's first ask of the hold comes before its claim, the second before its send. A
		 * refusal ends the request with the refused value, which the run records as its own refusal (`sdk.ts` hands the
		 * stream the run's recorder), and the response fails. The server declines a submission the hold admits, and the
		 * response then fails with a provider error, or with `declined: "stop"` ends normally. The other calls answer from
		 * a mock: first `later`, in order, then "answered". `calls` holds each call's user texts; `ends` the stop reason of
		 * each assistant turn the session ended.
		 */
		function steeredSession(options: {
			hold: DispatchHold;
			steeredCall?: number;
			declined?: "error" | "stop";
			later?: MockHandler[];
		}) {
			const mock = createMockModel({ responses: options.later ?? [], handler: { content: ["answered"] } });
			const calls: string[][] = [];
			const opened = Promise.withResolvers<void>();
			const streamFn: StreamFn = async (model, context, streamOptions) => {
				calls.push(userTexts(context.messages));
				if (calls.length !== (options.steeredCall ?? 1)) return mock.stream(model, context, streamOptions);
				const live = streamOptions?.liveSteering;
				if (!live) throw new Error("live steering was not offered");
				const onRefusal = target.primaryRunRefusalRecorder();
				const request = new AbortController();
				const ended = Promise.withResolvers<{ reason: StopReason; errorMessage?: string }>();
				const pump = new CodexSteerPump(
					live,
					{
						steer: async (_previousResponseId, _input, onSent) => {
							onSent();
							ended.resolve(
								options.declined === "stop"
									? { reason: "stop" }
									: {
											reason: "error",
											errorMessage: "the server declined the steer, then the response failed",
										},
							);
							return { accepted: false };
						},
					},
					messages => messages.map(message => ({ role: "user", content: message.content })),
					{
						hold: options.hold,
						signal: streamOptions?.signal
							? AbortSignal.any([streamOptions.signal, request.signal])
							: request.signal,
						onDispatchRefusal: error => {
							onRefusal(error);
							request.abort(error);
							ended.resolve({
								reason: "error",
								errorMessage: error instanceof Error ? error.message : String(error),
							});
						},
					},
				);
				streamOptions?.signal?.addEventListener("abort", () => ended.resolve({ reason: "aborted" }), {
					once: true,
				});
				const stream = new AssistantMessageEventStream();
				const partial = assistantMessage([]);
				stream.push({ type: "start", partial });
				pump.start("resp_1");
				void ended.promise.then(async ({ reason, errorMessage }) => {
					await pump.finish();
					if (reason === "error" || reason === "aborted") {
						stream.push({ type: "error", reason, error: { ...partial, stopReason: reason, errorMessage } });
					} else {
						stream.push({
							type: "done",
							reason: "stop",
							message: assistantMessage([{ type: "text", text: "ok" }]),
						});
					}
				});
				opened.resolve();
				return stream;
			};
			const target = createSession([], "one-at-a-time", streamFn);
			const ends: StopReason[] = [];
			target.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "assistant") ends.push(event.message.stopReason);
			});
			return { target, calls, ends, opened: opened.promise };
		}

		/** A background job's completion (a daemon that exited), which the session delivers in a turn of its own. */
		function queueLaunchCompletion(target: AgentSession): Promise<void> {
			const owner = target.sessionManager.getSessionId();
			return target.queueLaunchCompletion({
				event: "daemon-completed",
				completionId: "job-completion",
				owner,
				daemon: {
					name: "worker",
					id: "daemon-id",
					state: "exited",
					createdAt: 1,
					startedAt: 1,
					exitedAt: 2,
					exitCode: 0,
					restartCount: 0,
					outputBytes: 0,
					owner,
					persist: false,
					detached: false,
				},
			});
		}

		/** The steering the session still holds, and its record of the steer: queued, and in the transcript. */
		function steerState(target: AgentSession) {
			return {
				queued: target.getQueuedMessages().steering,
				recorded: occurrences(userTexts(target.agent.state.messages), "use tabs"),
			};
		}

		// A refusal by the request's dispatch hold of a steer's live submission ends that request. The steer stays queued,
		// but nothing the session does on its own (the settle drain, a queue notification, a drain scheduled earlier)
		// sends it again: only a later explicit request takes it, once. Failure mode: the agent requeues the refused steer
		// as it does a declined one, and the session's settle drain starts a run for it at once.
		it.each([
			["before the claim, with an Error", 1, new Error("held for review")],
			["before the claim, with a string", 1, "held for review"],
			["before the claim, with undefined", 1, undefined],
			["at the send, with an Error", 2, new Error("held for review")],
			["at the send, with a string", 2, "held for review"],
			["at the send, with undefined", 2, undefined],
		] as const)("keeps a steer the hold refused %s for the next explicit request", async (_name, at, refusal) => {
			const { target, calls, ends, opened } = steeredSession({ hold: refusingOnce(at, refusal) });
			const running = target.prompt("start");
			await opened;
			await target.steer("use tabs");
			await running;
			await target.waitForIdle();

			expect({ calls: calls.length, ends, ...steerState(target) }).toEqual({
				calls: 1,
				ends: ["error"],
				queued: ["use tabs"],
				recorded: 0,
			});

			await target.prompt("next");
			await target.waitForIdle();
			expect(calls).toHaveLength(2);
			expect(occurrences(calls[1], "use tabs")).toBe(1);
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
		});

		// The same, where a queued-message drain was scheduled first and the refused response is the one its run sent:
		// the drain that ends with that run starts no run for the refused steer either.
		it.each([
			["before the claim", 1],
			["at the send", 2],
		] as const)(
			"keeps a steer the hold refused %s in a queued-message drain's run for the next explicit request",
			async (_name, at) => {
				const { target, calls, ends, opened } = steeredSession({
					hold: refusingOnce(at, new Error("held for review")),
					steeredCall: 2,
				});
				await target.prompt("start");
				await target.followUp("check the tests");
				await opened;
				await target.steer("use tabs");
				await target.waitForIdle();

				expect({ calls: calls.length, ends, ...steerState(target) }).toEqual({
					calls: 2,
					ends: ["stop", "error"],
					queued: ["use tabs"],
					recorded: 0,
				});

				await target.prompt("next");
				await target.waitForIdle();
				expect(calls).toHaveLength(3);
				expect(occurrences(calls[2], "use tabs")).toBe(1);
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			},
		);

		// Control: new input after the refusal is a request of its own and still starts a run without a prompt; the
		// refused steer goes with that explicit input, once. The last request carries the whole transcript.
		it("still starts a run for a new steer typed after the refusal", async () => {
			const { target, calls, opened } = steeredSession({ hold: refusingOnce(2, new Error("held for review")) });
			const running = target.prompt("start");
			await opened;
			await target.steer("use tabs");
			await running;
			await target.waitForIdle();

			await target.steer("also lint");
			await target.waitForIdle();
			const last = calls.at(-1) ?? [];
			expect({
				calls: calls.length > 1,
				tabs: occurrences(last, "use tabs"),
				lint: occurrences(last, "also lint"),
			}).toEqual({ calls: true, tabs: 1, lint: 1 });
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
		});

		// Retained steering goes only to an explicit request. A run the session starts on its own after the refusal, for
		// a peer's IRC message or a finished background job, or the automatic retry of such a run's failed request,
		// does not carry it; it stays queued, and a later explicit prompt still delivers it once. Failure mode: the refused
		// steer is an ordinary next-run steer, and the first automatic run's steering poll takes it.
		it.each([
			[
				"a peer's IRC message wakes it",
				[],
				2,
				(target: AgentSession) =>
					target.deliverIrcMessage({ id: "m1", from: "peer", to: MAIN_AGENT_ID, body: "ping", ts: Date.now() }),
			],
			["a finished background job wakes it", [], 2, (target: AgentSession) => queueLaunchCompletion(target)],
			[
				"it retries the failed request of an IRC wake",
				[{ stopReason: "error", errorMessage: "503 service unavailable: overloaded_error retry-after-ms=50" }],
				3,
				(target: AgentSession) =>
					target.deliverIrcMessage({ id: "m1", from: "peer", to: MAIN_AGENT_ID, body: "ping", ts: Date.now() }),
			],
		] as const)(
			"withholds a refused steer from the run the session starts when %s",
			async (_name, later, runs, wake) => {
				const { target, calls, opened } = steeredSession({
					hold: refusingOnce(2, new Error("held for review")),
					later: [...later],
				});
				const running = target.prompt("start");
				await opened;
				await target.steer("use tabs");
				await running;
				await target.waitForIdle();

				await wake(target);
				await target.waitForIdle();
				expect({
					calls: calls.length,
					carried: occurrences(calls.slice(1).flat(), "use tabs"),
					...steerState(target),
				}).toEqual({ calls: runs, carried: 0, queued: ["use tabs"], recorded: 0 });

				await target.prompt("next");
				await target.waitForIdle();
				expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			},
		);

		// A withheld steer changes no delivery decision. Follow-ups the user holds (they ended a wait, so follow-ups start
		// no turn of their own until the next prompt) stay parked across an IRC wake while a refused steer is withheld,
		// as they do once that steer is taken back, so the wake's run takes neither. Failure mode: the wake's parking
		// check counts the withheld steer as queued steering, parks nothing, and the wake's run delivers the follow-up.
		it.each([
			["while the refused steer is withheld", false],
			["once the refused steer is taken back (control)", true],
		] as const)("keeps held follow-ups parked across an IRC wake %s", async (_name, takeBack) => {
			const parked = Promise.withResolvers<void>();
			const refusal = Promise.withResolvers<void>();
			let asked = 0;
			const { target, calls, opened } = steeredSession({
				hold: () => {
					if (++asked !== 2) return;
					parked.resolve();
					return refusal.promise;
				},
			});
			const running = target.prompt("start");
			await opened;
			await target.followUp("check the tests");
			await target.steer("use tabs");
			await parked.promise;
			target.suppressAutoResumeUntilPrompt();
			refusal.reject(new Error("held for review"));
			await running;
			await target.waitForIdle();
			if (takeBack) expect(target.removeQueuedMessage("use tabs", "steering")).toBe(true);

			await target.deliverIrcMessage({ id: "m1", from: "peer", to: MAIN_AGENT_ID, body: "ping", ts: Date.now() });
			await target.waitForIdle();
			// The wake puts a parked follow-up back once its turn settles; parked or queued, it is still pending.
			expect({
				calls: calls.length,
				carried: occurrences(calls.slice(1).flat(), "check the tests"),
				steering: target.getQueuedMessages().steering,
				pendingFollowUps: userTexts([...target.agent.peekFollowUpQueue(), ...target.heldQueuedMessages]),
			}).toEqual({
				calls: 2,
				carried: 0,
				steering: takeBack ? [] : ["use tabs"],
				pendingFollowUps: ["check the tests"],
			});
		});

		// Controls: no hold refused the steer. The server declined it, and the response then failed with a provider error
		// or ended normally: the steer is delivered as before, without a prompt, once.
		it.each([
			["failed", "error"],
			["ended normally", "stop"],
		] as const)("delivers a steer the server declined on its own when the response %s", async (_name, declined) => {
			const { target, calls, opened } = steeredSession({ hold: () => {}, declined });
			const running = target.prompt("start");
			await opened;
			await target.steer("use tabs");
			await running;
			await target.waitForIdle();

			expect(calls.length).toBeGreaterThan(1);
			expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
		});

		// Cancellation twin: the session is aborted while the hold waits at the send, and the hold rejects afterwards.
		// That is a cancellation, not a refusal: the steer goes back to the queue as on any abort and is delivered as
		// before. Failure mode: the late rejection is taken for a refusal, and the steer is withheld.
		it("delivers a steer as before when the session is aborted while the hold waits", async () => {
			const parked = Promise.withResolvers<void>();
			const late = Promise.withResolvers<void>();
			let asked = 0;
			const { target, calls, opened } = steeredSession({
				hold: () => {
					if (++asked !== 2) return;
					parked.resolve();
					return late.promise;
				},
			});
			const running = target.prompt("start");
			await opened;
			await target.steer("use tabs");
			await parked.promise;
			await target.abort();
			late.reject("held for review");
			await running;
			await target.waitForIdle();

			expect(calls.length).toBeGreaterThan(1);
			expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
		});

		/** Leaves a steer queued that the hold refused at its live send: withheld from every run until explicit input. */
		async function refuseSteer(later: MockHandler[] = []) {
			const steered = steeredSession({ hold: refusingOnce(2, new Error("held for review")), later });
			const running = steered.target.prompt("start");
			await steered.opened;
			await steered.target.steer("use tabs");
			await running;
			await steered.target.waitForIdle();
			return steered;
		}

		// A bare resume (the refused run left its prompt unanswered, so the resume continues it without a prompt) is an
		// explicit request: the steer the refusal withheld goes with its continuation, once. Failure mode: the resume
		// schedules its continuation without releasing the withheld steer, which waits for yet another request.
		it("takes a steer the hold refused into a bare resume's continuation, once", async () => {
			const { target, calls } = await refuseSteer();

			await target.resume();
			await target.waitForIdle();
			expect({
				calls: calls.length,
				carried: occurrences(calls[1] ?? [], "use tabs"),
				...steerState(target),
			}).toEqual({
				calls: 2,
				carried: 1,
				queued: [],
				recorded: 1,
			});
		});

		// A custom prompt the user submits is an explicit request: the withheld steer goes with its run, once. One an
		// agent submits is not (control): the steer stays withheld. Failure mode: the custom prompt starts its run
		// without releasing the withheld steer, which waits for yet another request.
		it.each([
			["a user's custom prompt takes it", "user", 1],
			["an agent's custom prompt leaves it withheld (control)", "agent", 0],
		] as const)("%s", async (_name, attribution, carried) => {
			const { target, calls } = await refuseSteer();

			await target.promptCustomMessage({ ...customPayload("custom request"), attribution });
			await target.waitForIdle();
			expect({
				calls: calls.length,
				carried: occurrences(calls[1] ?? [], "use tabs"),
				...steerState(target),
			}).toEqual({
				calls: 2,
				carried,
				queued: carried ? [] : ["use tabs"],
				recorded: carried,
			});
		});

		// A custom steer the user queues while a run the session started on its own streams (a peer's IRC wake) is
		// explicit input: the withheld steer goes with it at that run's next steering poll, once. An agent's custom steer
		// is not (control). Failure mode: the custom queue paths queue the steer without releasing the withheld one,
		// which waits for yet another request.
		it.each([
			["a user's custom message", "user", "send", 1],
			["a user's queued custom prompt", "user", "prompt", 1],
			["an agent's custom message (control)", "agent", "send", 0],
		] as const)(
			"lets %s queued during an automatic run take the withheld steer",
			async (_name, attribution, via, carried) => {
				const wakeStreams = Promise.withResolvers<void>();
				const releaseWake = Promise.withResolvers<void>();
				const { target, calls } = await refuseSteer([
					async () => {
						wakeStreams.resolve();
						await releaseWake.promise;
						return { content: ["answered the wake"] };
					},
				]);

				const waking = target.deliverIrcMessage({
					id: "m1",
					from: "peer",
					to: MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await wakeStreams.promise;
				const payload = { ...customPayload("custom steer"), attribution };
				if (via === "send") await target.sendCustomMessage(payload, { deliverAs: "steer" });
				else await target.promptCustomMessage(payload, { streamingBehavior: "steer" });
				releaseWake.resolve();
				await waking;
				await target.waitForIdle();
				// A request after the wake carries the withheld steer once it is released; the transcript records it once.
				expect({
					custom: customOccurrences(target),
					carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
					...steerState(target),
				}).toEqual({
					custom: ["custom steer"],
					carried: carried === 1,
					queued: carried ? [] : ["use tabs"],
					recorded: carried,
				});
			},
		);
	});
});
