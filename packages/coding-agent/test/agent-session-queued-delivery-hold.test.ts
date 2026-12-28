import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import type { ManualPass, ManualPassKind } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompactionMethodOrder } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	cfgRetryBaseDelayMs,
	cfgRetryEnabled,
	cfgRetryMaxDelayMs,
	cfgRetryMaxRetries,
	cfgRetryModelFallback,
	cfgRetryRetryAfterTotalWaitMs,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

/** The user texts a model request carries that are one of the markers below, in context order. */
type Request = string[];

const A = "release-A";
const B = "release-B";
const B2 = "release-B2";
const C = "person-C";
const SDK_STEER = "sdk-steer";
const SDK_PROMPT = "sdk-prompt";
const MARKERS = [A, B, B2, C, SDK_STEER, SDK_PROMPT];

/** A thinking-only provider failure the retry policy retries (a committed text block would make it replay-unsafe). */
const RETRYABLE_FAILURE: MockResponse = {
	content: [{ type: "thinking", thinking: "Transient provider failure." }],
	stopReason: "error",
	errorMessage: "503 service unavailable: overloaded_error retry-after-ms=20",
};

/** The same failure with a longer retry-after, so the retry is still pending while the walk goes on. */
const SLOW_RETRYABLE_FAILURE: MockResponse = {
	...RETRYABLE_FAILURE,
	errorMessage: "503 service unavailable: overloaded_error retry-after-ms=300",
};

/** The text a queued user message carries. */
function textOf(message: AgentMessage): string {
	if (message.role !== "user") return "";
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

describe("AgentSession maintenance record: queued input and its release", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let tempDir: TempDir;
	let sessionManager: SessionManager;
	let session: AgentSession;
	let requests: Request[];
	/** Resolves the waiter registered for the n-th request (1-based), once it is made. */
	let requestWaiters: Map<number, PromiseWithResolvers<void>>;
	/** The response of the n-th request, when not the default answer. */
	let responses: Map<number, MockResponse>;
	/** Holds the response of the n-th request until it settles, when set. */
	let gates: Map<number, Promise<void>>;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-record-release-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model");
		model = bundled;
	});

	afterAll(async () => {
		authStorage.close();
		try {
			await sharedDir.remove();
		} catch {}
	});

	// Setup and teardown build and close a whole session: on a loaded box they can outlast the default hook timeout.
	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-record-release-");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		requests = [];
		requestWaiters = new Map();
		responses = new Map();
		gates = new Map();
		const mock = createMockModel({ handler: respond });
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm: compactionModule.defaultConvertToLlm,
			streamFn: mock.stream,
			getApiKey: () => "test-key",
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"retry.enabled": false,
			}),
			modelRegistry,
		});
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "pass summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});
	}, 30_000);

	afterEach(async () => {
		await session.dispose();
		try {
			await tempDir.remove();
		} catch {}
		vi.restoreAllMocks();
	}, 30_000);

	/** The scripted provider: records each request's marker texts, then answers (held by `gates`, set by `responses`). */
	async function respond(context: Context): Promise<MockResponse> {
		const texts = context.messages.flatMap(message =>
			message.role === "user"
				? typeof message.content === "string"
					? [message.content]
					: message.content.flatMap(part => (part.type === "text" ? [part.text] : []))
				: [],
		);
		requests.push(texts.filter(text => MARKERS.includes(text)));
		const n = requests.length;
		requestWaiters.get(n)?.resolve();
		await gates.get(n);
		return responses.get(n) ?? { content: [`answer ${n}`] };
	}

	/** Resolves when the n-th model request is made. */
	function request(n: number): Promise<void> {
		let waiter = requestWaiters.get(n);
		if (!waiter) {
			waiter = Promise.withResolvers<void>();
			requestWaiters.set(n, waiter);
			if (requests.length >= n) waiter.resolve();
		}
		return waiter.promise;
	}

	/**
	 * Lets scheduled drains and continuations run, for the assertions that nothing was sent. Real time: the session
	 * schedules its queued-message continuations with real delays (`scheduler.wait`) beside the live agent loop and
	 * the mock provider, which fake timers would stop; there is no event for a continuation that never starts.
	 */
	async function settle(): Promise<void> {
		for (let turn = 0; turn < 4; turn++) await Bun.sleep(100);
	}

	/** Runs the pass body of `kind` on `pass`; it returns once the body stopped at awaiting-release or settled. */
	function runPass(kind: ManualPassKind, pass?: ManualPass): Promise<unknown> {
		return kind === "compact" ? session.compact(undefined, { pass }) : session.handoff(undefined, { pass });
	}

	/** The release walk's admission of `text` as a prompt: awaits its admission only, not its turn. */
	function admit(text: string, pass: ManualPass, prompts: Promise<boolean>[]): Promise<void> {
		const admitted = Promise.withResolvers<void>();
		const prompting = session.prompt(text, {
			releasedBy: pass,
			streamingBehavior: "followUp",
			onPromptAdmitted: () => admitted.resolve(),
		});
		prompts.push(prompting);
		return Promise.race([
			admitted.promise,
			prompting.then(() => {
				throw new Error(`${text} settled before its admission`);
			}),
		]);
	}

	/**
	 * One retry, after the provider's short retry-after, on the same model (overrides win over the isolated
	 * settings). A failure that states a wait outlives `retry.maxRetries` and is bounded by time instead
	 * (`retry.retryAfterTotalWaitMs`, e75b4ab651), so that bound is set below the stated waits here: the budget
	 * these cases need to end is an attempt count, and the failures they script all state one.
	 */
	function enableOneRetry(): void {
		cfgRetryEnabled.override(session.settings, true);
		cfgRetryMaxRetries.override(session.settings, 1);
		cfgRetryBaseDelayMs.override(session.settings, 5);
		cfgRetryMaxDelayMs.override(session.settings, 5_000);
		cfgRetryModelFallback.override(session.settings, false);
		cfgRetryRetryAfterTotalWaitMs.override(session.settings, 1);
	}

	/**
	 * A terminal-owned compaction with an SDK steer queued while it is held, stopped at awaiting-release.
	 */
	async function compactWithQueuedSteer(): Promise<ManualPass> {
		const pass = session.beginManualPass("compact", "terminal");
		const body = runPass("compact", pass);
		await session.steer(SDK_STEER);
		await body;
		return pass;
	}

	/** Waits for the n-th request, at most `ms` of real time (a run the session refused would never make it). */
	function requestWithin(n: number, ms = 3_000): Promise<void> {
		return Promise.race([request(n), Bun.sleep(ms)]);
	}

	it("delivers a steer queued during an SDK compaction once, after the record settles", async () => {
		const summarizing = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			summarizing.resolve();
			await finish.promise;
			return {
				summary: "pass summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});
		const compaction = session.compact();
		await summarizing.promise;
		await session.steer(SDK_STEER);
		await settle();
		const requestsWhileHeld = requests.length;
		finish.resolve();
		await compaction;
		await request(1);
		await session.waitForIdle();
		await settle();

		expect({ requestsWhileHeld, requests }).toEqual({ requestsWhileHeld: 0, requests: [[SDK_STEER]] });
	});

	it.each(["compact", "handoff"] as const)(
		"releases the terminal batch of a %s first, then input queued during the pass: each once, in order",
		async kind => {
			const pass = session.beginManualPass(kind, "terminal");
			const body = runPass(kind, pass);
			// An SDK steer queued while the record is held.
			await session.steer(SDK_STEER);
			await body;
			await settle();
			const beforeRelease = { phase: pass.phase, requests: requests.length };

			const prompts: Promise<boolean>[] = [];
			await pass.release(async () => {
				await admit(A, pass, prompts);
				await session.followUp(B, undefined, { releasedBy: pass });
			});
			await request(3);
			await Promise.all(prompts);
			await session.waitForIdle();
			await settle();

			expect(beforeRelease).toEqual({ phase: "awaiting-release", requests: 0 });
			expect(pass.outcome).toBe("committed");
			expect(requests).toEqual([[A], [A, B], [A, B, SDK_STEER]]);
		},
	);

	it("revokes a release when the record is cancelled while it awaits it: nothing is delivered and it settles once", async () => {
		const settled: number[] = [];
		const stop = session.onManualPassSettled(record => settled.push(record.id));
		const pass = session.beginManualPass("compact", "terminal");
		const body = runPass("compact", pass);
		await session.steer(SDK_STEER);
		await body;

		// Esc, /new or a session switch while the terminal still replays.
		session.abortCompaction();
		const afterCancel = { phase: pass.phase, outcome: pass.outcome, held: session.currentManualPass };
		let walked = false;
		await pass.release(async () => {
			walked = true;
		});
		await settle();
		stop();

		expect(afterCancel).toEqual({ phase: "settled", outcome: "cancelled", held: undefined });
		expect({ walked, settled, requests }).toEqual({ walked: false, settled: [pass.id], requests: [] });
		// Session-queued input stays queued: a later /new clears it, a later prompt takes it.
		expect(session.agent.peekSteeringQueue()).toHaveLength(1);
	});

	it("admits a plain SDK prompt parked on the record as a follow-up behind the turn its release started", async () => {
		const pass = session.beginManualPass("compact", "terminal");
		const body = runPass("compact", pass);
		const sdkPrompt = session.prompt(SDK_PROMPT);
		await body;
		const aAnswer = Promise.withResolvers<void>();
		gates.set(1, aAnswer.promise);

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
		});
		await request(1);
		// It wakes while A's turn streams: it is queued, not refused, and its promise resolves.
		const sdkResult = await sdkPrompt.then(
			result => result,
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
		aAnswer.resolve();
		await request(2);
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();

		expect(sdkResult).toBe(true);
		expect(requests).toEqual([[A], [A, SDK_PROMPT]]);
	});

	it("interrupts the turn a release started when the record is cancelled before its walk completes", async () => {
		const pass = session.beginManualPass("compact", "terminal");
		await runPass("compact", pass);
		// A's turn holds its answer until it is aborted.
		responses.set(1, { content: ["answer 1"], delayMs: 60_000 });
		const walkHeld = Promise.withResolvers<void>();
		const walkReached = Promise.withResolvers<void>();
		let revokedInWalk = false;

		const prompts: Promise<boolean>[] = [];
		const release = pass.release(async context => {
			await admit(A, pass, prompts);
			// A later skill of the batch is still being prepared.
			walkReached.resolve();
			await walkHeld.promise;
			revokedInWalk = context.signal.aborted;
		});
		await walkReached.promise;
		await request(1);
		session.abortCompaction();
		const outcome = pass.outcome;
		// Bounded real wait: a turn the cancel did not interrupt would hold its answer for a minute.
		await Promise.race([session.agent.waitForIdle(), Bun.sleep(2_000)]);
		const streamingAfterCancel = session.agent.state.isStreaming;
		walkHeld.resolve();
		await release;
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();

		expect({ outcome, streamingAfterCancel, revokedInWalk }).toEqual({
			outcome: "cancelled",
			streamingAfterCancel: false,
			revokedInWalk: true,
		});
		expect(requests).toEqual([[A]]);
	});

	it("keeps a staged follow-up first after Esc stops the release's turn: no automatic run, then the next prompt, the follow-up, the SDK steer", async () => {
		const pass = session.beginManualPass("compact", "terminal");
		await runPass("compact", pass);
		responses.set(1, { content: ["answer 1"], delayMs: 60_000 });

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			await session.followUp(B, undefined, { releasedBy: pass });
		});
		await request(1);
		await session.steer(SDK_STEER);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await Promise.all(prompts);
		await settle();
		const afterEsc = [...requests];

		await session.prompt(C);
		await request(4);
		await session.waitForIdle();
		await settle();

		expect(afterEsc).toEqual([[A]]);
		expect(requests).toEqual([[A], [A, C], [A, C, B], [A, C, B, SDK_STEER]]);
	});

	it("refuses a prompt that never parked on the record while the release's turn runs: only a parked one is queued", async () => {
		const pass = session.beginManualPass("compact", "terminal");
		await runPass("compact", pass);
		responses.set(1, { content: ["answer 1"], delayMs: 60_000 });

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
		});
		await request(1);
		// A fresh prompt from another surface: it waited on no record, so the release's turn leaves it busy.
		const refusal = await session.prompt(C).then(
			() => "queued",
			(error: unknown) => (error instanceof Error ? error.constructor.name : String(error)),
		);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await Promise.all(prompts);
		await settle();

		expect(refusal).toBe("AgentBusyError");
		expect(requests).toEqual([[A]]);
	});
	it("hands staged input that the release's run and its one continuation both left back to its owner, out of the queues, in staging order", async () => {
		const returned: Array<[number, string[]]> = [];
		const pass = await compactWithQueuedSteer();
		// A's run fails (no retry): it ends without taking the staged follow-ups.
		const aGate = Promise.withResolvers<void>();
		gates.set(1, aGate.promise);
		responses.set(1, { content: ["partial"], stopReason: "error", errorMessage: "provider exploded" });
		// The one continuation runs and takes nothing.
		const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {});
		const stop = session.onManualPassReturnedInput((record, messages) => {
			continueSpy.mockRestore();
			returned.push([record.id, messages.map(textOf)]);
		});

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			await session.followUp(B, undefined, { releasedBy: pass });
			await session.followUp(B2, undefined, { releasedBy: pass });
		});
		aGate.resolve();
		await Promise.all(prompts);
		await requestWithin(2);
		await session.waitForIdle();
		await settle();
		stop();

		expect(returned).toEqual([[pass.id, [B, B2]]]);
		expect(session.agent.peekFollowUpQueue().map(textOf)).toEqual([]);
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		// The SDK steer queued during the pass goes once, after the returned input; the returned input goes nowhere.
		expect(requests).toEqual([[A], [A, SDK_STEER]]);
	});

	it("counts a retry as the release's one continuation: the retry takes the staged follow-up, then the SDK steer goes", async () => {
		enableOneRetry();
		const pass = await compactWithQueuedSteer();
		const aGate = Promise.withResolvers<void>();
		gates.set(1, aGate.promise);
		responses.set(1, RETRYABLE_FAILURE);

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			await session.followUp(B, undefined, { releasedBy: pass });
		});
		aGate.resolve();
		await requestWithin(4);
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();

		expect(requests).toEqual([[A], [A], [A, B], [A, B, SDK_STEER]]);
	});

	it("starts no second run after a retry that also left the staged follow-up: it goes back to its owner", async () => {
		enableOneRetry();
		const returned: string[][] = [];
		const stop = session.onManualPassReturnedInput((_record, messages) => returned.push(messages.map(textOf)));
		const pass = await compactWithQueuedSteer();
		const aGate = Promise.withResolvers<void>();
		gates.set(1, aGate.promise);
		responses.set(1, RETRYABLE_FAILURE);
		responses.set(2, RETRYABLE_FAILURE);

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			await session.followUp(B, undefined, { releasedBy: pass });
		});
		aGate.resolve();
		await requestWithin(2);
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();
		stop();

		expect(returned).toEqual([[B]]);
		// A and its retry, and no run that sends B.
		expect(requests.slice(0, 2)).toEqual([[A], [A]]);
		expect(requests.some(request => request.includes(B))).toBe(false);
	});

	it("starts no continuation for a staged follow-up while the ACP client owns the turns; its next prompt goes first, then the follow-up, then the SDK steer", async () => {
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		const pass = await compactWithQueuedSteer();

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			// The release's run ends, and its client prompt settles, before B is staged: that run cannot take it.
			await prompts[0];
			await session.followUp(B, undefined, { releasedBy: pass });
		});
		await settle();
		await session.waitForIdle();
		const afterRelease = requests.map(request => [...request]);
		const queuedAfterRelease = session.agent.peekFollowUpQueue().map(textOf);

		await session.prompt(C);
		await requestWithin(4);
		await session.waitForIdle();
		await settle();

		expect({ afterRelease, queuedAfterRelease }).toEqual({ afterRelease: [[A]], queuedAfterRelease: [B] });
		expect(requests).toEqual([[A], [A, C], [A, C, B], [A, C, B, SDK_STEER]]);
	});
	it("counts a retry announced during the walk as the one continuation: the retry takes the staged follow-up, then the SDK steer goes", async () => {
		enableOneRetry();
		const pass = await compactWithQueuedSteer();
		responses.set(1, SLOW_RETRYABLE_FAILURE);
		const retryAnnounced = Promise.withResolvers<void>();
		const stopWatching = session.subscribe(event => {
			if (event.type === "auto_retry_start") retryAnnounced.resolve();
		});

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			// A fails and its retry is announced, still pending, before B is staged.
			await retryAnnounced.promise;
			await session.followUp(B, undefined, { releasedBy: pass });
		});
		await requestWithin(4);
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();
		stopWatching();

		expect(requests).toEqual([[A], [A], [A, B], [A, B, SDK_STEER]]);
	});

	it("starts no further run after a retry announced during the walk also left the staged follow-up", async () => {
		enableOneRetry();
		const returned: string[][] = [];
		const stop = session.onManualPassReturnedInput((_record, messages) => returned.push(messages.map(textOf)));
		const pass = await compactWithQueuedSteer();
		responses.set(1, SLOW_RETRYABLE_FAILURE);
		responses.set(2, RETRYABLE_FAILURE);
		const retryAnnounced = Promise.withResolvers<void>();
		const stopWatching = session.subscribe(event => {
			if (event.type === "auto_retry_start") retryAnnounced.resolve();
		});

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			await retryAnnounced.promise;
			await session.followUp(B, undefined, { releasedBy: pass });
		});
		await requestWithin(2);
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();
		stop();
		stopWatching();

		expect(returned).toEqual([[B]]);
		expect(requests.slice(0, 2)).toEqual([[A], [A]]);
		expect(requests.some(request => request.includes(B))).toBe(false);
	});

	it("drops a release's admissions still being prepared when the record is cancelled: nothing queued, no turn", async () => {
		const held = Promise.withResolvers<void>();
		const entered: string[] = [];
		const bothEntered = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (images?.some(image => image.data === "held")) {
				entered.push("image");
				if (entered.length === 2) bothEntered.resolve();
				await held.promise;
			}
			return images;
		});
		const image: ImageContent = { type: "image", data: "held", mimeType: "image/png" };
		const pass = await compactWithQueuedSteer();

		const outcomes: Promise<string>[] = [];
		const outcomeOf = (promise: Promise<unknown>): Promise<string> =>
			promise.then(
				() => "admitted",
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
		const walkReached = Promise.withResolvers<void>();
		const walkEnd = Promise.withResolvers<void>();
		const release = pass.release(async () => {
			// The first admission (a turn) and a staged one, both still preparing their images.
			outcomes.push(
				outcomeOf(session.prompt(A, { releasedBy: pass, streamingBehavior: "followUp", images: [image] })),
			);
			outcomes.push(outcomeOf(session.followUp(B, [image], { releasedBy: pass })));
			await bothEntered.promise;
			walkReached.resolve();
			await walkEnd.promise;
		});
		await walkReached.promise;
		// Esc (or /new) while both are prepared.
		session.abortCompaction();
		held.resolve();
		const settledOutcomes = await Promise.all(outcomes);
		walkEnd.resolve();
		await release;
		await settle();

		expect(settledOutcomes).toEqual(["CompactionCancelledError", "CompactionCancelledError"]);
		expect(session.agent.peekFollowUpQueue().map(textOf)).toEqual([]);
		expect(session.agent.peekSteeringQueue().map(textOf)).toEqual([SDK_STEER]);
		expect(requests).toEqual([]);
		expect(session.agent.state.isStreaming).toBe(false);
	});
	it("admits a plain prompt sent inside runReleasedBy without parking it on the record, and still parks the same prompt outside", async () => {
		const pass = session.beginManualPass("compact", "terminal");
		await runPass("compact", pass);
		// Outside the release walk: it parks on the record.
		const outside = session.prompt(SDK_PROMPT);
		await settle();
		const parkedOutside = requests.length === 0;

		// Inside the walk's own step (an extension command whose handler sends a message and awaits it): the plain
		// prompt carries the release's token, is admitted at once and runs; the walk does not wait on itself.
		const release = pass.release(async () => {
			await session.runReleasedBy(pass, async () => {
				await session.prompt(A);
			});
		});
		const walkEnded = await Promise.race([release.then(() => true), Bun.sleep(5_000).then(() => false)]);
		await outside;
		await session.waitForIdle();
		await settle();

		expect({ parkedOutside, walkEnded }).toEqual({ parkedOutside: true, walkEnded: true });
		expect(requests).toEqual([[A], [A, SDK_PROMPT]]);
	});

	it("keeps the staged priority when the gate refuses the release's continuation as it comes to run", async () => {
		const returned: string[][] = [];
		const stop = session.onManualPassReturnedInput((_record, messages) => returned.push(messages.map(textOf)));
		// The ACP client starts deferring agent-initiated turns between the release's gate check and the run of the
		// continuation it schedules.
		let deferred = false;
		session.setClientBridge({
			capabilities: {},
			get deferAgentInitiatedTurns() {
				return deferred;
			},
		});
		vi.spyOn(logger, "debug").mockImplementation((message: string, context?: unknown) => {
			if (
				message === "agent.continue scheduled" &&
				(context as { source?: string } | undefined)?.source === "maintenance-release"
			) {
				deferred = true;
			}
		});
		const pass = await compactWithQueuedSteer();
		// A's run fails (no retry) and ends before it can take B.
		const aGate = Promise.withResolvers<void>();
		gates.set(1, aGate.promise);
		responses.set(1, { content: ["partial"], stopReason: "error", errorMessage: "provider exploded" });

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			await session.followUp(B, undefined, { releasedBy: pass });
		});
		aGate.resolve();
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();
		const afterRelease = { returned: [...returned], queued: session.agent.peekFollowUpQueue().map(textOf), deferred };

		await session.prompt(C);
		await requestWithin(4);
		await session.waitForIdle();
		await settle();
		stop();

		expect(afterRelease).toEqual({ returned: [], queued: [B], deferred: true });
		expect(requests).toEqual([[A], [A, C], [A, C, B], [A, C, B, SDK_STEER]]);
	});
	it("keeps input queued during the pass off the first request of a lone terminal prompt the release starts", async () => {
		const pass = await compactWithQueuedSteer();

		const prompts: Promise<boolean>[] = [];
		// The batch's only item starts the turn: nothing is staged, and the walk ends at its admission.
		await pass.release(async () => {
			await admit(A, pass, prompts);
		});
		await requestWithin(2);
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();

		expect(requests).toEqual([[A], [A, SDK_STEER]]);
	});

	it("drops a send that the walk's own step makes after a cancel revoked the release", async () => {
		const pass = session.beginManualPass("compact", "terminal");
		await runPass("compact", pass);
		const handlerReached = Promise.withResolvers<void>();
		const handlerGate = Promise.withResolvers<void>();
		let sent: Promise<string> = Promise.resolve("not sent");
		// An extension command the walk runs: its handler is gated before it sends its message.
		const release = pass.release(async () => {
			await session.runReleasedBy(pass, async () => {
				handlerReached.resolve();
				await handlerGate.promise;
				sent = session.sendUserMessage(A).then(
					() => "sent",
					(error: unknown) => (error instanceof Error ? error.name : String(error)),
				);
				await sent;
			});
		});
		await handlerReached.promise;
		session.abortCompaction();
		const outcome = await pass.settled;
		handlerGate.resolve();
		await release;
		await settle();

		expect({ outcome, sent: await sent }).toEqual({ outcome: "cancelled", sent: "CompactionCancelledError" });
		expect(requests).toEqual([]);
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(session.agent.peekFollowUpQueue()).toEqual([]);
	});

	it("gives a staged follow-up promoted to steering its continuation after the release's run fails before taking it", async () => {
		const pass = await compactWithQueuedSteer();
		const aGate = Promise.withResolvers<void>();
		gates.set(1, aGate.promise);
		responses.set(1, { content: ["partial"], stopReason: "error", errorMessage: "provider exploded" });

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			await session.followUp(B, undefined, { releasedBy: pass });
		});
		await request(1);
		// Ctrl+Enter's follow-up is promoted to a steer while A's first request is still out.
		const promoted = session.promoteQueuedMessage(B);
		aGate.resolve();
		await requestWithin(3);
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();

		expect(promoted).toBe(true);
		expect(requests).toEqual([[A], [A, B], [A, B, SDK_STEER]]);
	});
	it("runs overflow recovery for a turn the walk's own step awaits, and the walk completes", async () => {
		// The provider answers as the session's own model, so its overflow counts as the active model's.
		session.agent.streamFn = createMockModel({ id: model.id, provider: model.provider, handler: respond }).stream;
		const recoveries: string[] = [];
		const stopWatching = session.subscribe(event => {
			if (event.type === "auto_compaction_start") recoveries.push(event.reason);
		});
		const pass = session.beginManualPass("compact", "terminal");
		await runPass("compact", pass);
		const compactions = () => sessionManager.getBranch().filter(entry => entry.type === "compaction").length;
		const compactionsBefore = compactions();
		// The turn the in-place extension send starts overflows the model's real window.
		const window = model.contextWindow ?? 200_000;
		const overflowTokens = window + 50_000;
		responses.set(1, {
			content: [{ type: "text", text: "" }],
			stopReason: "error",
			errorMessage: `prompt is too long: ${overflowTokens} tokens > ${window} maximum`,
			usage: { input: overflowTokens },
		});

		const release = pass.release(async () => {
			await session.runReleasedBy(pass, async () => {
				await session.sendUserMessage(A);
			});
		});
		// Bounded real wait: a recovery that waited on the release would never let the walk end.
		const walkEnded = await Promise.race([release.then(() => true), Bun.sleep(10_000).then(() => false)]);
		if (!walkEnded) {
			// The deadlock this probes: end it, so the rest of the test cannot wait forever.
			session.abortCompaction();
			await pass.settled;
			await session.abort();
		}
		await session.waitForIdle();
		await settle();
		stopWatching();

		expect(walkEnded).toBe(true);
		expect(recoveries).toEqual(["overflow"]);
		expect(compactions()).toBe(compactionsBefore + 1);
		expect(requests[0]).toEqual([A]);
		expect(requests).toHaveLength(2);
	});
	it("ends the release's hold when its walk completes after the run it started made its first request", async () => {
		const pass = await compactWithQueuedSteer();
		const aAnswer = Promise.withResolvers<void>();
		gates.set(1, aAnswer.promise);

		const prompts: Promise<boolean>[] = [];
		await pass.release(async () => {
			await admit(A, pass, prompts);
			// A later step of the walk ends only after A's first request went out (its answer is still held).
			await request(1);
		});
		for (let turn = 0; turn < 20 && session.agent.isQueuedDeliveryHeld; turn++) await Promise.resolve();
		const heldAfterWalk = session.agent.isQueuedDeliveryHeld;
		aAnswer.resolve();
		await requestWithin(2);
		await Promise.all(prompts);
		await session.waitForIdle();
		await settle();

		expect({ outcome: pass.outcome, heldAfterWalk }).toEqual({ outcome: "committed", heldAfterWalk: false });
		expect(requests).toEqual([[A], [A, SDK_STEER]]);
	});
});
