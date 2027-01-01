import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	type AgentTool,
	ASIDE_MESSAGE_DISCARD,
	type StreamFn,
} from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type {
	ExtensionAPI,
	InputEventResult,
	SendUserInputResult,
	WithdrawQueuedResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import * as memoryBackend from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import {
	cfgCompactionEnabled,
	cfgCompactionKeepRecentTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	assertDelivery,
	assertTagGone,
	contentText,
	type Delivery,
	hiddenCompanion,
	NOTICE,
	OTHER,
	OTHER_TAG,
	pendingInput,
	persistedTranscript,
	type Queue,
	queueInput,
	queueTarget,
	sendCard,
	TAG,
	tagOf,
	TARGET,
	TYPED,
} from "./fixtures/queued-withdrawal";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";

interface Harness {
	session: AgentSession;
	manager: SessionManager;
	mock: MockModel;
	temp: TempDir;
}

const interrupt = { reason: USER_INTERRUPT_LABEL };

function withdraw(session: AgentSession, tags: readonly string[], options?: { forInterrupt?: boolean }) {
	expect(typeof session.withdrawQueued).toBe("function");
	return session.withdrawQueued(tags, options);
}

function expectSurvivors(messages: readonly AgentMessage[]): void {
	expect(messages.map(message => [contentText(message), tagOf(message)])).toEqual([
		[TYPED, undefined],
		[OTHER, OTHER_TAG],
	]);
}

async function queueSurvivors(session: AgentSession, delivery: Delivery): Promise<void> {
	await queueInput(session, delivery, TYPED);
	await queueInput(session, delivery, OTHER, OTHER_TAG);
}

function expectQueuedSurvivors(session: AgentSession, delivery: Exclude<Delivery, "aside">): void {
	expectSurvivors(delivery === "steer" ? session.agent.peekSteeringQueue() : session.agent.peekFollowUpQueue());
}

describe("AgentSession tagged queue withdrawal", () => {
	let current: Harness | undefined;
	let auth: AuthStorage | undefined;
	let directory: TempDir | undefined;

	afterEach(async () => {
		try {
			await current?.session.dispose();
		} finally {
			auth?.close();
			await directory?.remove();
			current = undefined;
			auth = undefined;
			directory = undefined;
		}
	});

	async function createSession(
		responses: MockHandler[],
		onInput?: (text: string) => Promise<void>,
		persisted = false,
		options?: {
			modelId?: string;
			inheritedCacheKey?: string;
			thinkingLevel?: ConfiguredThinkingLevel;
			transformProviderContext?: AgentOptions["transformProviderContext"];
			transformContext?: AgentOptions["transformContext"];
			beforeCompact?: () => Promise<void>;
			onAgentStart?: (prompt: string) => void | Promise<void>;
			onSwitch?: () => Promise<void>;
			onLoad?: (pi: ExtensionAPI) => void;
			advisorStreamFn?: StreamFn;
			tools?: AgentTool[];
			nativeJudge?: boolean;
			/** Further `input` handlers, registered after `onInput` in this order. */
			inputHandlers?: Array<(text: string) => Promise<InputEventResult | undefined>>;
			jobs?: AsyncJobManager;
		},
	): Promise<Harness> {
		const temp = (directory = TempDir.createSync("@pi-withdraw-queue-"));
		const storage = (auth = await AuthStorage.create(":memory:"));
		storage.keys.setRuntime("anthropic", "test-key");
		if (options?.advisorStreamFn) storage.keys.setRuntime("openai", "test-advisor-key");
		if (options?.nativeJudge) storage.keys.setRuntime("typesafe", "test-judge-key");
		const modelRegistry = new ModelRegistry(storage, temp.join("models.yml"));
		const manager = persisted
			? SessionManager.create(temp.path(), temp.join("sessions"))
			: SessionManager.inMemory(temp.path());
		const mock = createMockModel({ responses, handler: { content: ["done"] } });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: getBundledModel("anthropic", options?.modelId ?? "claude-sonnet-4-5")!,
				systemPrompt: ["Test"],
				tools: options?.tools ?? [],
			},
			convertToLlm,
			transformContext: options?.transformContext,
			transformProviderContext: options?.transformProviderContext,
			streamFn: mock.stream,
			promptCacheKey: options?.inheritedCacheKey,
		});
		let extensionRunner: ExtensionRunner | undefined;
		const beforeCompact = options?.beforeCompact;
		const inputHandlers = options?.inputHandlers ?? [];
		const onAgentStart = options?.onAgentStart;
		const onSwitch = options?.onSwitch;
		const onLoad = options?.onLoad;
		if (onInput || beforeCompact || onAgentStart || onSwitch || onLoad || inputHandlers.length > 0) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					onLoad?.(pi);
					if (onInput) {
						pi.on("input", async event => {
							await onInput(event.text);
							return undefined;
						});
					}
					for (const handler of inputHandlers) pi.on("input", event => handler(event.text));
					if (onAgentStart) {
						pi.on("before_agent_start", async event => {
							await onAgentStart(event.prompt);
							return undefined;
						});
					}
					if (onSwitch) pi.on("session_switch", onSwitch);
					if (beforeCompact) {
						pi.on("session_before_compact", async ({ preparation }) => {
							await beforeCompact();
							return {
								compaction: {
									summary: "earlier work summarized",
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
									details: {},
								},
							};
						});
					}
				},
				temp.path(),
				new EventBus(),
				runtime,
				"hold-input",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, temp.path(), manager, modelRegistry);
		}
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			...(options?.advisorStreamFn && {
				"advisor.syncBacklog": "1",
				"retry.modelFallback": true,
				"retry.fallbackChains": { "openai/gpt-5.5": [] },
			}),
		});
		if (options?.nativeJudge) settings.setModelRole("judge", "typesafe/jev-1.14.0");
		if (options?.advisorStreamFn) settings.setModelRole("advisor", "openai/gpt-5.5");
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			extensionRunner,
			...(options?.tools && {
				toolRegistry: new Map(options.tools.map(tool => [tool.name, tool])),
				builtInToolNames: options.tools.map(tool => tool.name),
			}),
			...(options?.jobs && { agentId: MAIN_AGENT_ID, ownedAsyncJobManager: options.jobs }),
			thinkingLevel: options?.thinkingLevel,
			providerPromptCacheKeySource: options?.inheritedCacheKey ? "fork" : undefined,
			...(options?.advisorStreamFn && {
				advisorConfigs: [{ name: "reviewer", model: "openai/gpt-5.5" }],
				advisorTools: fixedAdvisorTools(),
				advisorStreamFn: options.advisorStreamFn,
			}),
		});
		agent.setSteeringMode("all");
		agent.setFollowUpMode("all");
		return (current = { session, manager, mock, temp });
	}

	/** An abortable stream keeps the first model call open; no timer releases it during the test. */
	async function createParkedSession(
		tail: MockHandler[] = [],
		onInput?: (text: string) => Promise<void>,
		persisted = false,
	) {
		const started = Promise.withResolvers<void>();
		const harness = await createSession(
			[
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
				...tail,
			],
			onInput,
			persisted,
		);
		return { ...harness, streamStarted: started.promise };
	}

	async function finish(harness: Harness, running: Promise<unknown>, callsBeforeWithdrawal: number): Promise<void> {
		const { session } = harness;
		await session.abort(interrupt);
		await running;
		await checkNextPrompt(harness, callsBeforeWithdrawal);
	}

	async function checkNextPrompt(harness: Harness, callsBeforeWithdrawal: number): Promise<void> {
		const { session, manager, mock } = harness;
		await session.waitForIdle();
		await session.prompt("one more prompt");
		await session.waitForIdle();
		assertTagGone(session);
		assertDelivery(session, manager, mock, callsBeforeWithdrawal);
	}

	const queuedRows = [
		{
			name: "W1: withdraws a tagged steer with its hidden companion and keeps an untagged and an other-tagged steer",
			delivery: "steer",
			queue: "steering",
			companion: true,
		},
		{
			name: "W2: withdraws a tagged follow-up with its hidden companion",
			delivery: "followUp",
			queue: "followUp",
			companion: true,
		},
		{
			name: "W3: withdraws a tagged skill prompt queued as a steer",
			delivery: "steer",
			queue: "steering",
			skill: true,
		},
		{
			name: "W4: withdraws a tagged skill prompt queued as a follow-up",
			delivery: "followUp",
			queue: "followUp",
			skill: true,
		},
		{
			name: "W5: withdraws a tagged aside and the companions queued before it from the aside queue",
			delivery: "aside",
			queue: "aside",
			companion: true,
		},
		{
			name: "W6: withdraws a tagged skill prompt queued as an aside",
			delivery: "aside",
			queue: "aside",
			skill: true,
		},
		{
			name: "C1: withdraws a tagged card queued as a steer",
			delivery: "steer",
			queue: "steering",
			card: true,
		},
		{
			name: "C2: withdraws a tagged card queued as a follow-up",
			delivery: "followUp",
			queue: "followUp",
			card: true,
		},
		{
			name: "C3: withdraws a tagged card queued as an aside",
			delivery: "aside",
			queue: "aside",
			card: true,
		},
	] satisfies readonly {
		name: string;
		delivery: Delivery;
		queue: Queue;
		skill?: boolean;
		companion?: boolean;
		card?: boolean;
	}[];

	for (const row of queuedRows) {
		for (const survivors of row.delivery === "aside" ? (["steer", "aside"] as const) : [row.delivery]) {
			it(row.delivery === "aside" ? `${row.name} (survivors: ${survivors})` : row.name, async () => {
				const harness = await createParkedSession();
				const { session, manager, mock, streamStarted } = harness;
				const running = session.prompt("first task");
				try {
					await streamStarted;
					const target = await queueTarget(session, row.delivery, row);
					await queueSurvivors(session, survivors);
					if (row.delivery === "aside") expect(session.agent.hasQueuedAsides?.()).toBe(true);
					const discarded: AgentMessage[] = [];
					const receipted =
						row.delivery === "aside" && row.companion ? [...target.companions, target.message] : [];
					for (const record of receipted) {
						Object.defineProperty(record, ASIDE_MESSAGE_DISCARD, {
							value: () => discarded.push(record),
						});
					}
					const before = mock.calls.length;
					expect(withdraw(session, [TAG])).toEqual({
						withdrawn: [{ tag: TAG, queue: row.queue, state: "queued", ...target }],
						taken: [],
					});
					assertTagGone(session, target.companions);
					expect(discarded).toEqual(receipted);
					if (survivors === "aside") expect(session.agent.hasQueuedAsides?.()).toBe(true);
					else expectQueuedSurvivors(session, survivors);
					if (row.delivery === "aside" && survivors === "steer")
						expect(session.agent.hasQueuedAsides?.()).toBe(false);
					await finish(harness, running, before);
					expect(discarded).toEqual(receipted);

					if (row.name.startsWith("W1:")) {
						const recorded = persistedTranscript(manager);
						expect(recorded).toContainEqual({ text: OTHER, tag: OTHER_TAG });
						expect(withdraw(session, [OTHER_TAG])).toEqual({ withdrawn: [], taken: [] });
						expect(persistedTranscript(manager)).toEqual(recorded);
						expect(session.agent.state.messages.map(tagOf)).toContain(OTHER_TAG);
					}
				} finally {
					if (session.isStreaming) await session.abort(interrupt);
					await running;
				}
			});
		}
	}

	it("preserves the separately tagged hidden custom record immediately before a withdrawn input", async () => {
		const harness = await createParkedSession();
		const { session, mock, streamStarted } = harness;
		const running = session.prompt("first task");
		try {
			await streamStarted;
			await queueInput(session, "followUp", TYPED);
			const independent = { ...hiddenCompanion(), content: OTHER, tag: OTHER_TAG };
			session.agent.followUp(independent);
			const target = await queueTarget(session, "followUp");
			expect(session.agent.peekFollowUpQueue().slice(-2)).toEqual([independent, target.message]);
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "followUp", state: "queued", ...target }],
				taken: [],
			});
			expect(session.agent.peekFollowUpQueue()[1]).toBe(independent);
			expectQueuedSurvivors(session, "followUp");
			await finish(harness, running, mock.calls.length);
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	for (const survivors of ["steer", "aside"] as const) {
		it(`W7: withdraws a tagged aside a deferred wake holds (survivors: ${survivors})`, async () => {
			const poolStreamStarted = Promise.withResolvers<void>();
			const harness = await createParkedSession(
				survivors === "steer"
					? [
							() => {
								poolStreamStarted.resolve();
								return { content: ["working in the pool"], delayMs: 60_000 };
							},
						]
					: [],
			);
			const { session, mock, streamStarted } = harness;
			const wakeReached = Promise.withResolvers<void>();
			const releaseWake = Promise.withResolvers<void>();
			const waitForYield = session.whenWorkPoolYieldSettled.bind(session);
			const waitForPool = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(async () => {
				wakeReached.resolve();
				await releaseWake.promise;
				await waitForYield();
			});
			const deferred = spyOn(IrcBridge.prototype, "queueDeferredWake");
			const running = session.prompt("first task");
			let pooled: Promise<boolean> | undefined;
			try {
				await streamStarted;
				const target = await queueTarget(session, "aside");
				if (survivors === "aside") await queueSurvivors(session, "aside");
				// End the first loop without the user-interrupt latch: the missed asides ask for a wake.
				session.agent.abort();
				await wakeReached.promise;
				await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
				releaseWake.resolve();
				await running;
				await session.waitForIdle();
				expect(deferred.mock.calls.flatMap(([records]) => records)).toContain(target.message);
				expect(session.ircWakesPending).toBe(true);
				expect(session.agent.hasQueuedAsides?.()).toBe(false);
				if (survivors === "steer") {
					// A pooled turn cannot drain the deferred wake; keep the unrelated steers pending beside it.
					pooled = session.prompt("pooled worker");
					await poolStreamStarted.promise;
					await queueSurvivors(session, "steer");
				}
				const before = mock.calls.length;
				expect(withdraw(session, [TAG])).toEqual({
					withdrawn: [{ tag: TAG, queue: "aside", state: "queued", ...target }],
					taken: [],
				});
				assertTagGone(session);
				expect(session.ircWakesPending).toBe(survivors === "aside");
				expect(session.agent.hasQueuedAsides?.()).toBe(false);
				if (survivors === "steer") expectQueuedSurvivors(session, "steer");
				await session.abort(interrupt);
				await pooled;
				await session.setWorkPoolYieldItems([]);
				await checkNextPrompt(harness, before);
			} finally {
				releaseWake.resolve();
				waitForPool.mockRestore();
				deferred.mockRestore();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
				await pooled;
			}
		});
	}

	it("W8: withdraws a tagged steer from a batch claimed for preparation and prepares the rest again", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const claimed = Promise.withResolvers<AbortSignal>();
		const releaseClaim = Promise.withResolvers<void>();
		const harness = await createSession([
			async () => {
				firstStarted.resolve();
				await releaseFirst.promise;
				return { content: ["first response"] };
			},
		]);
		const { session, mock } = harness;
		const preparations: AgentMessage[][] = [];
		const prepare = session.agent.prepareQueuedMessages!;
		session.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			preparations.push([...messages]);
			if (preparations.length === 1) {
				claimed.resolve(signal);
				await releaseClaim.promise;
			}
			if (signal.aborted) return undefined;
			return prepare(messages, signal, queue);
		};
		const running = session.prompt("first task");
		try {
			await firstStarted.promise;
			const target = await queueTarget(session, "steer");
			await queueSurvivors(session, "steer");
			releaseFirst.resolve();
			const signal = await claimed.promise;
			expect(preparations[0]?.map(tagOf)).toEqual([TAG, undefined, OTHER_TAG]);
			expect(session.agent.peekUndeliveredQueuedMessages()).toEqual([]);
			const before = mock.calls.length;
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "queued", ...target }],
				taken: [],
			});
			expect(signal.aborted).toBe(true);
			assertTagGone(session);
			expectQueuedSurvivors(session, "steer");
			releaseClaim.resolve();
			await running;
			await session.waitForIdle();
			expect(preparations).toHaveLength(2);
			expectSurvivors(preparations[1]!);
			expect(JSON.stringify(mock.calls[before]?.context.messages)).toContain(OTHER);
			await finish(harness, running, before);
		} finally {
			releaseFirst.resolve();
			releaseClaim.resolve();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
			session.agent.prepareQueuedMessages = prepare;
		}
	});

	it("W9: withdraws a held tagged follow-up so its holder never puts it back", async () => {
		const wakeStarted = Promise.withResolvers<void>();
		const releaseWake = Promise.withResolvers<void>();
		const harness = await createParkedSession([
			async () => {
				wakeStarted.resolve();
				await releaseWake.promise;
				return { content: ["wake response"] };
			},
		]);
		const { session, mock, streamStarted } = harness;
		const running = session.prompt("first task");
		try {
			await streamStarted;
			const target = await queueTarget(session, "followUp");
			await queueSurvivors(session, "followUp");
			await session.abort(interrupt);
			await running;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			const delivery = await session.deliverIrcMessage({
				id: "wake-1",
				from: "Peer",
				to: "Main",
				body: "wake",
				ts: Date.now(),
			});
			expect(delivery).toBe("woken");
			await wakeStarted.promise;
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect([...session.heldQueuedMessages].map(tagOf)).toEqual([TAG, undefined, OTHER_TAG]);
			const before = mock.calls.length;
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "followUp", state: "held", ...target }],
				taken: [],
			});
			assertTagGone(session);
			expectSurvivors([...session.heldQueuedMessages]);
			releaseWake.resolve();
			await session.waitForIdle();
			expect(session.heldQueuedMessages.size).toBe(0);
			expectQueuedSurvivors(session, "followUp");
			await finish(harness, running, before);
		} finally {
			releaseWake.resolve();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it("W10: withdraws a tagged input while it is admitted: it is never queued or run, and sendUserInput answers withdrawn", async () => {
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const harness = await createParkedSession([], async text => {
			if (text !== TARGET) return;
			entered.resolve();
			await released.promise;
		});
		const { session, manager, mock, streamStarted } = harness;
		const running = session.prompt("first task");
		let admission: Promise<SendUserInputResult> | undefined;
		try {
			await streamStarted;
			await queueSurvivors(session, "steer");
			admission = sendSessionUserInput(session, TARGET, { tag: TAG });
			await entered.promise;
			assertTagGone(session);
			const before = mock.calls.length;
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
				taken: [],
			});
			released.resolve();
			expect(await admission).toEqual({ handled: "withdrawn" });
			assertTagGone(session);
			expectQueuedSurvivors(session, "steer");
			await finish(harness, running, before);

			// A later submission may reuse the same correlation id.
			const resent = "new submission with the same tag";
			expect(await sendSessionUserInput(session, resent, { tag: TAG })).toEqual({ handled: "prompt" });
			await session.waitForIdle();
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
				{ text: resent, tag: TAG },
			]);
			expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain(resent);
		} finally {
			released.resolve();
			await admission?.catch(() => {});
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ kind: "ordinary abort of a plain prompt", skill: false, inspect: false },
		{ kind: "stop of a plain prompt", skill: false, inspect: true },
		{ kind: "ordinary abort of a skill prompt", skill: true, inspect: false },
		{ kind: "stop of a skill prompt", skill: true, inspect: true },
	])("O1: $kind leaves the idle opener to native abort", async ({ skill, inspect }) => {
		const { session, manager, mock } = await createSession([]);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const preflight = spyOn(session.modelRegistry, "getApiKey").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			return "test-key";
		});
		const sending = skill
			? session.promptCustomMessage({
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: TARGET,
					attribution: "user",
					display: true,
					tag: TAG,
				})
			: sendSessionUserInput(session, TARGET, { tag: TAG });
		try {
			await withTimeout(entered.promise, 2_000, "opening prompt did not reach its credential preflight");
			if (inspect) {
				expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [TAG] });
				expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [TAG] });
			}
			expect(mock.calls).toEqual([]);
			const aborting = session.abort(interrupt);
			release.resolve();
			await aborting;
			expect(await sending).toEqual(skill ? false : { handled: "prompt" });
			expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [] });
			expect(persistedTranscript(manager)).toEqual([]);
			expect(mock.calls).toEqual([]);
			assertTagGone(session);
		} finally {
			release.resolve();
			await sending.catch(() => {});
			preflight.mockRestore();
		}
	});

	for (const row of [
		{
			name: "W11: leaves a tagged input the run dequeued for its next model call in the run and lists it as taken",
			interrupt: false,
		},
		{
			name: "W12: with forInterrupt and an abort, a dequeued tagged input is never sent, recorded or requeued",
			interrupt: true,
		},
		{
			name: "W14: with forInterrupt and an abort, a tagged aside the run drained is not recorded or folded",
			interrupt: true,
			aside: true,
		},
	]) {
		it(row.name, async () => {
			const firstStarted = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const harness = await createSession([
				async () => {
					firstStarted.resolve();
					await releaseFirst.promise;
					return { content: ["first response"] };
				},
			]);
			const { session, manager, mock } = harness;
			let calls = 0;
			let preparedRequest = "";
			const removeGate = session.agent.addBeforeModelCallHook(async (_signal, context) => {
				if (calls++ !== 1) return;
				preparedRequest = JSON.stringify(context.messages);
				reached.resolve();
				await release.promise;
			});
			const running = session.prompt("first task");
			let aborting: Promise<void> | undefined;
			try {
				await firstStarted.promise;
				const target = await queueTarget(session, row.aside ? "aside" : "steer", { companion: row.aside });
				if (!row.aside) await queueSurvivors(session, "steer");
				releaseFirst.resolve();
				await reached.promise;
				expect(mock.calls).toHaveLength(1);
				expect(preparedRequest).toContain(TARGET);
				expect(session.agent.peekSteeringQueue()).toEqual([]);
				expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
				if (row.aside) {
					expect(session.agent.hasQueuedAsides?.()).toBe(false);
					expect(preparedRequest).toContain(NOTICE);
					await queueSurvivors(session, "steer");
				} else {
					expect(session.agent.peekUndeliveredQueuedMessages().map(tagOf)).toEqual([TAG, undefined, OTHER_TAG]);
				}
				const before = mock.calls.length;
				if (row.interrupt) {
					const result = withdraw(session, [TAG], { forInterrupt: true });
					aborting = session.abort(interrupt);
					expect(result).toEqual({
						withdrawn: [
							{
								tag: TAG,
								queue: row.aside ? "aside" : "steering",
								state: row.aside ? "drained" : "dequeued",
								...target,
							},
						],
						taken: [],
					});
					assertTagGone(session, target.companions);
					expectSurvivors(pendingInput(session));
					release.resolve();
					await aborting;
					await running;
					await checkNextPrompt(harness, before);
					if (row.aside) {
						expect(manager.getBranch()).not.toContainEqual(
							expect.objectContaining({
								type: "custom_message",
								customType: "ultrathink-notice",
								content: NOTICE,
							}),
						);
					}
				} else {
					expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [TAG] });
					expect(session.agent.peekUndeliveredQueuedMessages().map(tagOf)).toEqual([TAG, undefined, OTHER_TAG]);
					release.resolve();
					await running;
					await session.waitForIdle();
					const inputs = [TARGET, TYPED, OTHER];
					for (const text of inputs) expect(JSON.stringify(mock.calls[before]?.context.messages)).toContain(text);
					expect(persistedTranscript(manager).filter(message => inputs.includes(message.text))).toEqual([
						{ text: TARGET, tag: TAG },
						{ text: TYPED, tag: undefined },
						{ text: OTHER, tag: OTHER_TAG },
					]);
					expect(session.agent.state.messages.map(tagOf)).toContain(TAG);
				}
			} finally {
				releaseFirst.resolve();
				release.resolve();
				removeGate();
				if (aborting) await aborting;
				else if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		});
	}

	it.each([undefined, false, true])(
		"O1: an opening aside still records on abort (interrupt option: %s)",
		async forInterrupt => {
			const { session, manager, mock, streamStarted } = await createParkedSession();
			const credentialStarted = Promise.withResolvers<AbortSignal | undefined>();
			const credential = Promise.withResolvers<string>();
			const turnEvents: ("turn_start" | "turn_end")[] = [];
			const unsubscribe = session.agent.subscribe(event => {
				if (event.type === "turn_start" || event.type === "turn_end") turnEvents.push(event.type);
			});
			const running = session.prompt("first task");
			try {
				await streamStarted;
				const queued = await queueTarget(session, "aside", { companion: true });
				expect(withdraw(session, [TAG], { forInterrupt })).toEqual({
					withdrawn: [{ tag: TAG, queue: "aside", state: "queued", ...queued }],
					taken: [],
				});
				await queueTarget(session, "aside", { companion: true });
				session.agent.getApiKey =
					() =>
					({ signal }) => {
						credentialStarted.resolve(signal);
						return credential.promise;
					};
				// The first run ends without an Esc, so the stranded aside starts its own wake.
				session.agent.abort();
				const signal = await withTimeout(credentialStarted.promise, 2_000, "the wake did not reach credentials");
				expect(mock.calls).toHaveLength(1);
				expect(session.agent.hasQueuedAsides?.()).toBe(false);
				expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
				if (forInterrupt !== undefined) {
					expect(withdraw(session, [TAG], { forInterrupt })).toEqual({ withdrawn: [], taken: [TAG] });
				}
				const aborting = session.abort(interrupt);
				expect(signal?.aborted).toBe(true);
				credential.resolve("test-key");
				await aborting;
				await running;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(1);
				expect(turnEvents).toEqual(["turn_start", "turn_end", "turn_start", "turn_end"]);
				expect(persistedTranscript(manager)).toContainEqual({ tag: TAG, text: TARGET });
				expect(persistedTranscript(manager).map(message => message.text)).toContain(NOTICE);
				expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [] });
				await session.prompt("after the aborted wake");
				expect(mock.calls).toHaveLength(2);
				expect(mock.calls[1]?.context.messages.map(contentText)).toContain(TARGET);
			} finally {
				credential.resolve("test-key");
				unsubscribe();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each([false, true])(
		"O2: withdraws an aside and its companion while its wake waits for context replacement (interrupt: %s)",
		async forInterrupt => {
			const streamStarted = Promise.withResolvers<void>();
			const compactionStarted = Promise.withResolvers<void>();
			const releaseCompaction = Promise.withResolvers<void>();
			const { session, manager, mock } = await createSession(
				[
					{ content: ["earlier answer"] },
					() => {
						streamStarted.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
				],
				undefined,
				true,
				{
					beforeCompact: () => {
						compactionStarted.resolve();
						return releaseCompaction.promise;
					},
				},
			);
			await session.prompt("earlier task");
			let compacting: Promise<void> | undefined;
			let target: Awaited<ReturnType<typeof queueTarget>> | undefined;
			try {
				// Mode teardown holds the continuation until its original run settles, so
				// the three asides reach one wake while compaction is replacing the context.
				await session.withQueueDrainPaused(async () => {
					const running = session.prompt("now working");
					try {
						await withTimeout(streamStarted.promise, 2_000, "the original run did not reach its model");
						await queueInput(session, "aside", TYPED);
						target = await queueTarget(session, "aside", { companion: true });
						await queueInput(session, "aside", OTHER, OTHER_TAG);
					} finally {
						session.agent.abort();
						await running;
					}
				});
				// U runs idle compaction only once nothing can resume the session (`0730879325`), and these asides
				// can. The pause's end holds them as one wake for the idle delivery window; a manual compaction
				// started before that window closes cancels it and replaces the context while the wake waits, which
				// the compaction's reconnect then delivers.
				cfgCompactionEnabled.set(session.settings, true);
				cfgCompactionKeepRecentTokens.set(session.settings, 1);
				compacting = session.compact().then(() => {});
				await withTimeout(compactionStarted.promise, 2_000, "manual compaction did not start");
				if (!target) throw new Error("the tagged aside did not enter the original run's queue");
				expect(session.agent.hasQueuedAsides?.()).toBe(false);
				expect(session.ircWakesPending).toBe(true);
				expect(mock.calls).toHaveLength(2);
				expect(withdraw(session, [TAG], { forInterrupt })).toEqual({
					withdrawn: [{ tag: TAG, queue: "aside", state: "queued", ...target }],
					taken: [],
				});
				releaseCompaction.resolve();
				await compacting;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(3);
				const asideTexts = new Set([TYPED, OTHER, TARGET, NOTICE]);
				const request = mock.calls[2]?.context.messages.map(contentText).filter(text => asideTexts.has(text));
				expect(request).toEqual([TYPED, OTHER]);
				const transcript = persistedTranscript(manager);
				expect(transcript.filter(({ text }) => asideTexts.has(text))).toEqual([
					{ text: TYPED, tag: undefined },
					{ text: OTHER, tag: OTHER_TAG },
				]);
				expect(transcript.map(({ tag }) => tag)).not.toContain(TAG);
				assertTagGone(session);
			} finally {
				releaseCompaction.resolve();
				await compacting;
				await session.waitForIdle();
			}
		},
	);

	it.each(["steer", "aside"] as const)(
		"does not withdraw an emitted %s before its transcript append",
		async delivery => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, manager, mock } = await createSession([
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["first response"] };
				},
			]);
			const observed: { recorded: boolean; result: unknown }[] = [];
			const unsubscribe = session.agent.subscribe(event => {
				if (event.type !== "message_start" || tagOf(event.message) !== TAG) return;
				observed.push({
					recorded: session.agent.state.messages.includes(event.message),
					result: withdraw(session, [TAG]),
				});
			});
			const running = session.prompt("first task");
			try {
				await entered.promise;
				const target = await queueTarget(session, delivery, { companion: true });
				release.resolve();
				await running;
				expect(observed).toEqual([{ recorded: false, result: { withdrawn: [], taken: [] } }]);
				expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
					{ text: TARGET, tag: TAG },
				]);
				expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain(TARGET);
				expect(session.agent.state.messages).toContain(target.message);
			} finally {
				release.resolve();
				unsubscribe();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each([
		{ phase: "unsent", row: "W13a" },
		{ phase: "awaiting acknowledgment", row: "W13b" },
		{ phase: "acknowledged", row: "W13b" },
	] as const)("$row: applies host withdrawal to a live claim that is $phase", async ({ phase }) => {
		const streamStarted = Promise.withResolvers<void>();
		const allowClaim = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<string[]>();
		const harness = await createSession(
			[
				async (_context, options) => {
					const { liveSteering, signal } = options ?? {};
					if (!liveSteering || !signal) throw new Error("Expected a live steering channel");
					streamStarted.resolve();
					await allowClaim.promise;
					const claim = await liveSteering.claim(signal);
					if (!claim) throw new Error("Provider did not take the tagged steer");
					if (phase !== "unsent") claim.markSent?.();
					if (phase === "acknowledged") claim.accept();
					prepared.resolve(claim.messages.map(contentText));
					return { content: ["working"], delayMs: 60_000 };
				},
			],
			undefined,
			false,
			{
				transformContext: async messages =>
					messages.map(message =>
						message.role === "custom" && message.customType === "ultrathink-notice"
							? { role: "user", content: contentText(message), timestamp: message.timestamp }
							: message,
					),
			},
		);
		const { session, manager, mock } = harness;
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		const previousDialect = Bun.env.PI_DIALECT;
		delete Bun.env.PI_DIALECT;
		const running = session.prompt("first task");
		let aborting: Promise<void> | undefined;
		const ended = running.then(() => {
			throw new Error(session.agent.state.error ?? "The run ended before the live claim was prepared");
		});
		try {
			await Promise.race([streamStarted.promise, ended]);
			const target = await queueTarget(session, "steer", { companion: true });
			await queueSurvivors(session, "steer");
			const originals = [...session.agent.peekSteeringQueue()];
			allowClaim.resolve();
			expect(await Promise.race([prepared.promise, ended])).toEqual([NOTICE, TARGET, TYPED, OTHER]);
			expect(session.agent.peekLiveSteeredMessages()).toEqual(originals);
			expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [TAG] });
			const before = mock.calls.length;
			const result = withdraw(session, [TAG], { forInterrupt: true });
			aborting = session.abort(interrupt);
			if (phase === "unsent") {
				expect(result).toEqual({
					withdrawn: [{ tag: TAG, queue: "steering", state: "dequeued", ...target }],
					taken: [],
				});
				assertTagGone(session, target.companions);
				expectSurvivors(session.agent.peekLiveSteeredMessages());
			} else {
				expect(result).toEqual({ withdrawn: [], taken: [TAG] });
				expect(session.agent.peekLiveSteeredMessages()).toEqual(originals);
			}
			await aborting;
			await running;
			expect(session.agent.peekUndeliveredQueuedMessages()).toEqual([]);
			if (phase === "unsent") {
				expectQueuedSurvivors(session, "steer");
				await checkNextPrompt(harness, before);
			} else {
				// A normal abort still owns the whole batch. It requeues the originals in order.
				expect(session.agent.peekSteeringQueue()).toEqual(originals);
				expect(persistedTranscript(manager).map(({ tag }) => tag)).not.toContain(TAG);
			}
		} finally {
			allowClaim.resolve();
			try {
				if (aborting) await aborting;
				else if (session.isStreaming) await session.abort(interrupt);
			} finally {
				try {
					await running;
				} finally {
					if (previousDialect === undefined) delete Bun.env.PI_DIALECT;
					else Bun.env.PI_DIALECT = previousDialect;
				}
			}
		}
	});

	it("W15: after a withdrawal and a user abort, no turn starts for the withdrawn input and the untagged steer runs as before", async () => {
		const harness = await createParkedSession();
		const { session, mock, streamStarted } = harness;
		const running = session.prompt("first task");
		try {
			await streamStarted;
			const target = await queueTarget(session, "steer");
			await queueSurvivors(session, "steer");
			const before = mock.calls.length;
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "queued", ...target }],
				taken: [],
			});
			assertTagGone(session);
			expectQueuedSurvivors(session, "steer");
			await session.abort(interrupt);
			await running;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(before + 1);
			const automatic = JSON.stringify(mock.calls[before]!.context.messages);
			expect(automatic).toContain(TYPED);
			expect(automatic.indexOf(TYPED)).toBeLessThan(automatic.indexOf(OTHER));
			expect(automatic).not.toContain(TARGET);
			await checkNextPrompt(harness, before);
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it("W16: an unknown tag or an empty list changes nothing and emits no queue_update", async () => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		try {
			await streamStarted;
			await queueTarget(session, "steer");
			await queueSurvivors(session, "followUp");
			const { agent } = session;
			const steering = [...agent.peekSteeringQueue()];
			const followUp = [...agent.peekFollowUpQueue()];
			let updates = 0;
			const unsub = session.subscribe(event => {
				if (event.type === "queue_update") updates++;
			});
			try {
				for (const tags of [["bridge-msg-unknown"], []]) {
					expect(withdraw(session, tags)).toEqual({ withdrawn: [], taken: [] });
					expect(agent.peekSteeringQueue()).toEqual(steering);
					expect(agent.peekFollowUpQueue()).toEqual(followUp);
					expect(updates).toBe(0);
				}
			} finally {
				unsub();
			}
			await session.abort(interrupt);
			await running;
			await session.waitForIdle();
			await session.prompt("one more prompt");
			await session.waitForIdle();
			const texts = [TARGET, TYPED, OTHER];
			expect(persistedTranscript(manager).filter(message => texts.includes(message.text))).toEqual([
				{ text: TARGET, tag: TAG },
				{ text: TYPED, tag: undefined },
				{ text: OTHER, tag: OTHER_TAG },
			]);
			for (const text of texts) expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain(text);
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it("W17: withdraws a tagged aside held in a session transition's pending snapshot so a rollback never puts it back", async () => {
		const harness = await createParkedSession();
		const { session, manager, mock, temp, streamStarted } = harness;
		const running = session.prompt("first task");
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
			reached.resolve();
			await release.promise;
			throw new Error("forced switch failure");
		});
		let switching: Promise<boolean> | undefined;
		try {
			await streamStarted;
			const target = await queueTarget(session, "aside", { companion: true });
			await queueSurvivors(session, "aside");
			expect(session.agent.hasQueuedAsides?.()).toBe(true);
			const id = session.sessionId;
			switching = session.switchSession(temp.join("target.jsonl"));
			await reached.promise;
			expect(session.isSessionTransitioning).toBe(true);
			expect(session.agent.hasQueuedAsides?.()).toBe(false);
			const before = mock.calls.length;
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "aside", state: "queued", ...target }],
				taken: [],
			});
			assertTagGone(session);
			release.resolve();
			await expect(switching).rejects.toThrow("forced switch failure");
			expect(session.sessionId).toBe(id);
			await session.waitForIdle();
			await finish(harness, running, before);
		} finally {
			release.resolve();
			await switching?.catch(() => {});
			setSessionFile.mockRestore();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	// If this regresses, the outgoing session's rollback snapshot outlives a committed switch: a withdrawal in the
	// session that replaced it reports the outgoing session's discarded aside as queued and discards its receipt again.
	it("W18: a committed switch leaves no tagged aside of the outgoing session for a withdrawal in the session that replaced it", async () => {
		const targetStarted = Promise.withResolvers<void>();
		const harness = await createParkedSession(
			[
				() => {
					targetStarted.resolve();
					return { content: ["working in the target"], delayMs: 60_000 };
				},
			],
			undefined,
			true,
		);
		const { session, manager, temp, streamStarted } = harness;
		const targetManager = SessionManager.create(temp.path(), temp.join("sessions"));
		targetManager.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
		await targetManager.ensureOnDisk();
		const targetFile = targetManager.getSessionFile();
		if (!targetFile) throw new Error("Expected a target session file");
		await targetManager.close();
		const running = session.prompt("first task");
		let targetRunning: Promise<boolean> | undefined;
		try {
			await streamStarted;
			const outgoing = await queueTarget(session, "aside", { companion: true });
			const receipted = [...outgoing.companions, outgoing.message];
			const discarded: AgentMessage[] = [];
			for (const record of receipted) {
				Object.defineProperty(record, ASIDE_MESSAGE_DISCARD, { value: () => discarded.push(record) });
			}
			expect(await session.switchSession(targetFile)).toBe(true);
			expect(manager.getSessionFile()).toBe(targetFile);
			expect(discarded).toEqual(receipted);
			expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [] });
			expect(discarded).toEqual(receipted);

			// The same tag on the target session's own aside withdraws that aside alone.
			targetRunning = session.prompt("second task");
			await targetStarted.promise;
			const own = await queueTarget(session, "aside", { companion: true });
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "aside", state: "queued", ...own }],
				taken: [],
			});
			assertTagGone(session, own.companions);
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
			await targetRunning;
		}
	});

	it.each([true, false])(
		"W19: Stop withdraws a tagged send waiting for a plugin reload on an idle session (withdraw = %p)",
		async withdrawSend => {
			const { session, mock } = await createSession([{ content: ["answered"] }]);
			const reloading = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reload = session.reloadAll(async () => {
				reloading.resolve();
				await release.promise;
			});
			let sent: Promise<SendUserInputResult> | undefined;
			try {
				await reloading.promise;
				expect(session.hasRunInProgress).toBe(false);
				sent = sendSessionUserInput(session, "sent during the reload", { deliverAs: "followUp", tag: TAG });
				if (withdrawSend) {
					expect(
						withdraw(session, [TAG], { forInterrupt: true }).withdrawn.map(entry => [entry.tag, entry.state]),
					).toEqual([[TAG, "admitting"]]);
					await session.abort(interrupt);
				}
			} finally {
				release.resolve();
				await reload;
			}
			expect(await sent).toEqual({ handled: withdrawSend ? "withdrawn" : "prompt" });
			await session.waitForIdle();
			expect(session.agent.state.messages.some(message => tagOf(message) === TAG)).toBe(!withdrawSend);
			expect(mock.calls).toHaveLength(withdrawSend ? 0 : 1);
		},
	);

	it.each([true, false])(
		"W20: a send held in an input hook never runs in the session that replaced its own (replaced = %p)",
		async replace => {
			const hookEntered = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			const { session, manager, mock } = await createSession([{ content: ["answered"] }], async () => {
				hookEntered.resolve();
				await releaseHook.promise;
			});
			const sent = sendSessionUserInput(session, "carried over +500k", { tag: TAG });
			await hookEntered.promise;
			if (replace) expect(await session.newSession()).toBe(true);
			releaseHook.resolve();
			const outcome = await sent.catch((error: unknown) => error);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(replace ? 0 : 1);
			expect(manager.getTurnBudget().total).toBe(replace ? null : 500_000);
			expect(session.agent.state.messages.some(message => tagOf(message) === TAG)).toBe(!replace);
			if (replace) {
				expect(outcome).toBeInstanceOf(Error);
				expect((outcome as Error).message).toBe("The session changed while processing extension input.");
			} else {
				expect(outcome).toEqual({ handled: "prompt" });
			}
		},
	);

	const SESSION_CHANGED = "The session changed while processing extension input.";

	it.each([true, false])(
		"W21: a send waiting for a plugin reload never runs in the session /new made meanwhile (replaced = %p)",
		async replace => {
			const { session, manager, mock } = await createSession([{ content: ["answered"] }]);
			const reloading = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reload = session.reloadAll(async () => {
				reloading.resolve();
				await release.promise;
			});
			let sent: Promise<unknown> | undefined;
			try {
				await reloading.promise;
				sent = sendSessionUserInput(session, "carried over +500k", { tag: TAG }).catch((error: unknown) => error);
				await Bun.sleep(1);
				expect(session.isInputBlocked).toBe(true);
				if (replace) expect(await session.newSession()).toBe(true);
			} finally {
				release.resolve();
				await reload;
			}
			const outcome = await sent;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(replace ? 0 : 1);
			expect(manager.getTurnBudget().total).toBe(replace ? null : 500_000);
			expect(session.agent.state.messages.some(message => tagOf(message) === TAG)).toBe(!replace);
			if (replace) expect((outcome as Error).message).toBe(SESSION_CHANGED);
			else expect(outcome).toEqual({ handled: "prompt" });
		},
	);

	it.each([true, false])(
		"W22: once /new replaces the session, no later input hook sees a send an earlier one held (replaced = %p)",
		async replace => {
			const hookEntered = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			const secondHookSaw: string[] = [];
			const { session, mock } = await createSession(
				[{ content: ["answered"] }],
				async () => {
					hookEntered.resolve();
					await releaseHook.promise;
				},
				false,
				{
					inputHandlers: [
						async text => {
							secondHookSaw.push(text);
							return undefined;
						},
					],
				},
			);
			const sent = sendSessionUserInput(session, "held by the first hook").catch((error: unknown) => error);
			await hookEntered.promise;
			if (replace) expect(await session.newSession()).toBe(true);
			releaseHook.resolve();
			const outcome = await sent;
			await session.waitForIdle();
			expect(secondHookSaw).toEqual(replace ? [] : ["held by the first hook"]);
			expect(mock.calls).toHaveLength(replace ? 0 : 1);
			if (replace) expect((outcome as Error).message).toBe(SESSION_CHANGED);
			else expect(outcome).toEqual({ handled: "prompt" });
		},
	);

	it.each([true, false])(
		"W23: a hook that consumes a send after /new replaced its session gets the call rejected (replaced = %p)",
		async replace => {
			const hookEntered = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			const { session, mock } = await createSession([], undefined, false, {
				inputHandlers: [
					async () => {
						hookEntered.resolve();
						await releaseHook.promise;
						return { handled: true };
					},
				],
			});
			const sent = sendSessionUserInput(session, "consumed by the hook").catch((error: unknown) => error);
			await hookEntered.promise;
			if (replace) expect(await session.newSession()).toBe(true);
			releaseHook.resolve();
			const outcome = await sent;
			expect(mock.calls).toHaveLength(0);
			if (replace) expect((outcome as Error).message).toBe(SESSION_CHANGED);
			else expect(outcome).toEqual({ handled: "command" });
		},
	);

	it("W24: a send held across /new and a return to its own session never runs there", async () => {
		const hookEntered = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		const secondHookSaw: string[] = [];
		let hold = false;
		const { session, manager, mock } = await createSession(
			[{ content: ["answered"] }],
			async () => {
				if (!hold) return;
				hookEntered.resolve();
				await releaseHook.promise;
			},
			true,
			{
				inputHandlers: [
					async text => {
						secondHookSaw.push(text);
						return undefined;
					},
				],
			},
		);
		// Reopening restores the model of the file's last answer; the mock model is in no registry, so write none.
		manager.appendMessage({ role: "user", content: "first task", timestamp: Date.now() });
		await manager.ensureOnDisk();
		const originalFile = manager.getSessionFile();
		if (!originalFile) throw new Error("Expected the original session file");
		hold = true;
		const sent = sendSessionUserInput(session, "held by the first hook", { tag: TAG }).catch(
			(error: unknown) => error,
		);
		await hookEntered.promise;
		expect(await session.newSession()).toBe(true);
		expect(await session.switchSession(originalFile)).toBe(true);
		expect(manager.getSessionFile()).toBe(originalFile);
		releaseHook.resolve();
		const outcome = await sent;
		await session.waitForIdle();
		expect(secondHookSaw).toEqual([]);
		expect(mock.calls).toHaveLength(0);
		expect(session.agent.state.messages.some(message => tagOf(message) === TAG)).toBe(false);
		expect((outcome as Error).message).toBe(SESSION_CHANGED);
	});

	describe("tagged input effects wait for the transcript", () => {
		const MENTION = "^anthropic/claude-sonnet-4-5";
		const EFFECT_TEXT = `budget +500k for ${MENTION}`;
		const isAgentNoticeIn = (messages: readonly AgentMessage[]) => messages.filter(isAgentNotice);
		const isAgentNotice = (message: AgentMessage) =>
			message.role === "custom" && message.customType === "session-agent-notice";

		it("E1: a withdrawn tagged input leaves no turn budget, no model alias and no reserved alias name", async () => {
			const harness = await createParkedSession();
			const { session, manager, streamStarted } = harness;
			const running = session.prompt("first task");
			try {
				await streamStarted;
				await session.prompt(EFFECT_TEXT, { streamingBehavior: "followUp", tag: TAG });
				// Queued, not yet in the transcript: nothing applied.
				expect(manager.getTurnBudget().total).toBeNull();
				expect(session.modelMentions).toEqual([]);
				expect(withdraw(session, [TAG]).withdrawn.map(entry => entry.tag)).toEqual([TAG]);
				expect(manager.getTurnBudget().total).toBeNull();
				expect(session.modelMentions).toEqual([]);
				expect(
					manager.getEntries().some(entry => entry.type === "custom" && entry.customType === "model_mention"),
				).toBe(false);
			} finally {
				await session.abort(interrupt);
				await running;
			}
			await session.waitForIdle();
			// The withdrawn input released its alias name, so the next mention gets m1.
			await session.prompt(`ask ${MENTION}`);
			await session.waitForIdle();
			expect(session.modelMentions.map(mention => mention.agent)).toEqual(["m1"]);
		});

		it("E2: a delivered tagged follow-up applies its budget and alias when it reaches the transcript", async () => {
			const started = Promise.withResolvers<void>();
			const harness = await createSession([
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 200 };
				},
				{ content: ["second"] },
			]);
			const { session, manager, mock } = harness;
			const running = session.prompt("first task");
			await started.promise;
			await session.prompt(EFFECT_TEXT, { streamingBehavior: "followUp", tag: TAG });
			expect(manager.getTurnBudget().total).toBeNull();
			expect(session.modelMentions).toEqual([]);
			await running;
			await session.waitForIdle();
			expect(manager.getTurnBudget().total).toBe(500_000);
			expect(session.modelMentions.map(mention => mention.agent)).toEqual(["m1"]);
			// The alias was announced with the input, so the model met it with its notice.
			const sent = mock.calls.at(-1)!.context.messages;
			expect(JSON.stringify(sent)).toContain("m1");
			expect(session.agent.state.messages.filter(isAgentNotice)).toHaveLength(1);
		});

		it("E3: an earlier tagged budget that reaches the transcript later does not replace a later typed budget", async () => {
			const started = Promise.withResolvers<void>();
			const harness = await createSession([
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 200 };
				},
				{ content: ["second"] },
			]);
			const { session, manager } = harness;
			const running = session.prompt("first task");
			await started.promise;
			await session.prompt("tagged +500k", { streamingBehavior: "followUp", tag: TAG });
			await session.prompt("typed +200k", { streamingBehavior: "followUp" });
			expect(manager.getTurnBudget().total).toBe(200_000);
			await running;
			await session.waitForIdle();
			expect(session.agent.state.messages.some(message => tagOf(message) === TAG)).toBe(true);
			expect(manager.getTurnBudget().total).toBe(200_000);
		});

		it("E4: a tagged follow-up sent while a user interrupt settles still wakes the session", async () => {
			const harness = await createParkedSession([{ content: ["resumed"] }]);
			const { session, mock, streamStarted } = harness;
			const running = session.prompt("first task");
			await streamStarted;
			const aborting = session.abort(interrupt);
			const sent = session.prompt("after the interrupt", { streamingBehavior: "followUp", tag: TAG });
			await aborting;
			await running;
			await sent;
			await session.waitForIdle();
			expect(JSON.stringify(mock.calls.at(-1)!.context.messages)).toContain("after the interrupt");
		});

		it.each([false, true])(
			"E5: a shared alias still has a notice after withdrawing its first owner = %p",
			async withdrawFirst => {
				const started = Promise.withResolvers<void>();
				const { session, mock } = await createSession([
					() => {
						started.resolve();
						return { content: ["working"], delayMs: 150 };
					},
					{ content: ["answered"] },
				]);
				const running = session.prompt("first task");
				await started.promise;
				if (withdrawFirst)
					await session.prompt(`ask first ${MENTION}`, { streamingBehavior: "followUp", tag: TAG });
				await session.prompt(`ask second ${MENTION}`, { streamingBehavior: "followUp", tag: OTHER_TAG });
				if (withdrawFirst) expect(withdraw(session, [TAG]).withdrawn.map(entry => entry.tag)).toEqual([TAG]);
				await running;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(2);
				expect(session.modelMentions.map(item => item.agent)).toEqual(["m1"]);
				expect(session.agent.state.messages.some(message => tagOf(message) === OTHER_TAG)).toBe(true);
				expect(isAgentNoticeIn(session.agent.state.messages)).toHaveLength(1);
			},
		);

		it.each(["all", "one-at-a-time"] as const)(
			"E6: a new post-interrupt follow-up can wake behind an older one in %s mode",
			async mode => {
				const { session, mock, streamStarted } = await createParkedSession([{ content: ["resumed"] }]);
				session.agent.setFollowUpMode(mode);
				const running = session.prompt("first task");
				await streamStarted;
				await session.prompt("before interrupt", { streamingBehavior: "followUp", tag: OTHER_TAG });
				const aborting = session.abort(interrupt);
				const sent = session.prompt("new after interrupt", { streamingBehavior: "followUp", tag: TAG });
				await Promise.all([aborting, running, sent]);
				await session.waitForIdle();
				expect(session.agent.peekFollowUpQueue().map(contentText)).toEqual([]);
				expect(mock.calls.length).toBeGreaterThan(1);
			},
		);

		it.each(["followUp", "steer"] as const)(
			"E7: withdrawing the only wake from a before-dequeue hook keeps held follow-up suppressed: %s",
			async mode => {
				const { session, mock, streamStarted } = await createParkedSession([{ content: ["resumed"] }]);
				const running = session.prompt("first task");
				await streamStarted;
				await session.prompt("before interrupt", { streamingBehavior: "followUp", tag: OTHER_TAG });
				const aborting = session.abort(interrupt);
				const sent = session.prompt("new after interrupt", { streamingBehavior: mode, tag: TAG });
				const hook = Promise.withResolvers<string[]>();
				const detach = session.agent.addBeforeQueuedMessageDequeueHook(() => {
					detach();
					hook.resolve(withdraw(session, [TAG]).withdrawn.map(entry => entry.tag));
				});
				await Promise.all([aborting, running, sent]);
				expect(await withTimeout(hook.promise, 5000, "the dequeue hook did not run")).toEqual([TAG]);
				await session.waitForIdle();
				expect(session.agent.peekFollowUpQueue().map(contentText)).toEqual(["before interrupt"]);
				expect(mock.calls).toHaveLength(1);
			},
			7000,
		);

		it("E13: withdrawing the only wake while the held follow-up prepares keeps it suppressed", async () => {
			const { session, mock, streamStarted } = await createParkedSession([{ content: ["resumed"] }]);
			session.agent.setFollowUpMode("one-at-a-time");
			const running = session.prompt("first task");
			await streamStarted;
			await session.prompt("before interrupt", { streamingBehavior: "followUp", tag: OTHER_TAG });
			const prepare = session.agent.prepareQueuedMessages;
			if (!prepare) throw new Error("the session prepares no queued input");
			const prepared = Promise.withResolvers<{ batch: string[]; withdrawn: string[] }>();
			session.agent.prepareQueuedMessages = async (messages, signal, queue) => {
				session.agent.prepareQueuedMessages = prepare;
				const preparation = await prepare(messages, signal, queue);
				// The new follow-up authorized this older batch; take it back before the batch commits.
				const withdrawn = withdraw(session, [TAG]).withdrawn.map(entry => entry.tag);
				prepared.resolve({ batch: messages.map(contentText), withdrawn });
				return preparation;
			};
			const aborting = session.abort(interrupt);
			const sent = session.prompt("new after interrupt", { streamingBehavior: "followUp", tag: TAG });
			await Promise.all([aborting, running, sent]);
			expect(await withTimeout(prepared.promise, 5000, "the held batch was never prepared")).toEqual({
				batch: ["before interrupt"],
				withdrawn: [TAG],
			});
			await session.waitForIdle();
			expect(session.agent.peekFollowUpQueue().map(contentText)).toEqual(["before interrupt"]);
			expect(session.agent.state.messages.some(message => tagOf(message) === OTHER_TAG)).toBe(false);
			expect(mock.calls).toHaveLength(1);
		}, 7000);

		it("E8: a model preflight failure does not apply a tagged opener's effects", async () => {
			const { session, manager, mock } = await createSession([]);
			const clearModel = session.agent.setModel as (model: undefined) => void;
			clearModel.call(session.agent, undefined);
			await expect(session.prompt(`idle tagged +500k for ${MENTION}`, { tag: TAG })).rejects.toThrow(
				"No model selected",
			);
			expect(mock.calls).toHaveLength(0);
			expect(session.agent.state.messages.some(message => tagOf(message) === TAG)).toBe(false);
			expect(manager.getTurnBudget().total).toBeNull();
			expect(session.modelMentions).toEqual([]);
		});

		it("E10: a new session releases the alias a queued tagged input reserved", async () => {
			const { session, streamStarted } = await createParkedSession();
			const running = session.prompt("first task");
			await streamStarted;
			await session.prompt(`discarded ${MENTION}`, { streamingBehavior: "followUp", tag: TAG });
			expect(session.agent.peekFollowUpQueue().some(message => tagOf(message) === TAG)).toBe(true);
			expect(await session.newSession()).toBe(true);
			await running;
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(session.modelMentions).toEqual([]);
			// A different model: the discarded input's reserved name m1 must be free again.
			await session.prompt("ask ^anthropic/claude-opus-4-5");
			await session.waitForIdle();
			expect(session.modelMentions.map(item => item.agent)).toEqual(["m1"]);
		});

		it.each([false, true])(
			"E11: a refused plan waits for actual feedback when a queued tag is withdrawn = %p",
			async sendThenWithdraw => {
				const tool = (name: string): AgentTool => ({
					name,
					label: name,
					description: name,
					parameters: { type: "object", properties: {} },
					async execute() {
						return { content: [] };
					},
				});
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const { session, mock } = await createSession(
					[{ content: ["I will wait"] }, { content: ["unexpected reminder continuation"] }],
					undefined,
					false,
					{ tools: [tool("ask"), tool("propose")] },
				);
				session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
				const detach = session.agent.addBeforeModelCallHook(async () => {
					detach();
					started.resolve();
					await release.promise;
				});
				const running = session.prompt("first task");
				await started.promise;
				session.awaitUserBeforePlanDecision();
				if (sendThenWithdraw) {
					await session.prompt("tentative feedback", { streamingBehavior: "followUp", tag: TAG });
					expect(withdraw(session, [TAG]).withdrawn.map(entry => entry.tag)).toEqual([TAG]);
				}
				release.resolve();
				await running;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(1);
			},
		);

		it.each([false, true])(
			"E12: a delivered aside applies its model alias with idle drain paused = %p",
			async pause => {
				const { session, streamStarted } = await createParkedSession();
				const running = session.prompt("first task");
				await streamStarted;
				const settleWithAside = async () => {
					await session.prompt(`aside for ${MENTION}`, { streamingBehavior: "aside", tag: TAG });
					expect(session.modelMentions).toEqual([]);
					await session.abort(interrupt);
					await running;
					await session.prompt("next ordinary prompt");
				};
				if (pause) await session.withQueueDrainPaused(settleWithAside);
				else await settleWithAside();
				await session.waitForIdle();
				expect(session.agent.state.messages.some(message => tagOf(message) === TAG)).toBe(true);
				expect(session.modelMentions.map(item => item.agent)).toEqual(["m1"]);
			},
		);

		it("E9: an idle tagged prompt applies its budget and alias when its run emits it", async () => {
			const { session, manager } = await createSession([{ content: ["done"] }]);
			await session.prompt(`idle tagged +500k for ${MENTION}`, { tag: TAG });
			await session.waitForIdle();
			expect(manager.getTurnBudget().total).toBe(500_000);
			expect(session.modelMentions.map(item => item.agent)).toEqual(["m1"]);
			expect(session.agent.state.messages.filter(isAgentNotice)).toHaveLength(1);
		});
	});

	const cardTexts = [TARGET, OTHER, TYPED];

	/** Settles when something waits for the running turn to end: here, the turn of a next-turn card. */
	function nextIdleWait(session: AgentSession): Promise<void> {
		const reached = Promise.withResolvers<void>();
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		spyOn(session.agent, "waitForIdle").mockImplementation(() => {
			reached.resolve();
			return waitForIdle();
		});
		return withTimeout(reached.promise, 10_000, "nothing waited for the active run");
	}

	function cardRows(manager: SessionManager) {
		return persistedTranscript(manager).filter(({ text }) => cardTexts.includes(text));
	}

	function cardCounts(mock: MockModel, call: number): number[] {
		const request = JSON.stringify(mock.calls.at(call)?.context.messages ?? []);
		return cardTexts.map(text => request.split(text).length - 1);
	}

	/** Waits out the turns that the session starts by itself too. */
	async function settle(session: AgentSession): Promise<void> {
		do {
			await session.waitForIdle();
			await setImmediate();
		} while (session.isStreaming);
	}

	function failSessionFile(manager: SessionManager) {
		return spyOn(manager, "setSessionFile").mockImplementation(async () => {
			throw new Error("forced switch failure");
		});
	}

	function withdrawnCard(queue: Queue): WithdrawQueuedResult {
		const message = expect.objectContaining({ role: "custom", content: TARGET, tag: TAG });
		return { withdrawn: [{ tag: TAG, queue, state: "queued", message, companions: [] }], taken: [] };
	}

	function admittingCard(queue: Queue): WithdrawQueuedResult {
		return { withdrawn: [{ tag: TAG, queue, state: "admitting", companions: [] }], taken: [] };
	}

	it("C4: a Stop that withdraws a person's returned card still delivers the other waiting cards, each once", async () => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		try {
			await streamStarted;
			await sendCard(session, "aside", TARGET, TAG);
			await sendCard(session, "aside", OTHER, OTHER_TAG);
			await sendCard(session, "aside", TYPED);
			const result = withdraw(session, [TAG], { forInterrupt: true });
			await session.abort(interrupt);
			await running;
			await session.waitForIdle();

			expect(cardRows(manager)).toEqual([
				{ text: OTHER, tag: OTHER_TAG },
				{ text: TYPED, tag: undefined },
			]);
			expect(mock.calls).toHaveLength(2);
			expect(cardCounts(mock, 1)).toEqual([0, 1, 1]);
			expect(result).toEqual(withdrawnCard("aside"));
			expect(withdraw(session, [OTHER_TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [] });
			expect(cardRows(manager)).toHaveLength(2);
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ card: "with the withdrawn tag", tag: TAG, delivered: 0 },
		{ card: "without a tag", tag: undefined, delivered: 1 },
	])("C5: after a Stop, a card waiting alone $card gets $delivered turns", async ({ tag, delivered }) => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		try {
			await streamStarted;
			await sendCard(session, "aside", TARGET, tag);
			withdraw(session, [TAG], { forInterrupt: true });
			await session.abort(interrupt);
			await running;
			await session.waitForIdle();
			expect(cardRows(manager)).toHaveLength(delivered);
			expect(mock.calls).toHaveLength(1 + delivered);
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ moment: "before the switch ends", withdrawn: true },
		{ moment: "after the card's turn has started", withdrawn: false },
	])("C6: a card that a failed session switch puts back in the queue, withdrawn $moment", async ({ withdrawn }) => {
		const { session, manager, mock, temp, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		let result: WithdrawQueuedResult | undefined;
		const resolving = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		// A switch that rolls back calls this once the cards are in the queue again.
		session.setSessionSwitchReconciler(async () => {
			if (withdrawn) result = withdraw(session, [TAG]);
		});
		const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
			throw new Error("forced switch failure");
		});
		try {
			await streamStarted;
			await sendCard(session, "aside", TARGET, TAG);
			await sendCard(session, "aside", OTHER, OTHER_TAG);
			session.agent.getApiKey = () => () => {
				resolving.resolve();
				return credential.promise;
			};
			await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
			await withTimeout(resolving.promise, 10_000, "the cards' turn did not reach credential resolution");
			result ??= withdraw(session, [TAG]);
			credential.resolve("test-key");
			await running;
			await session.waitForIdle();
			const other = { text: OTHER, tag: OTHER_TAG };
			expect(cardRows(manager)).toEqual(withdrawn ? [other] : [{ text: TARGET, tag: TAG }, other]);
			expect(mock.calls).toHaveLength(2);
			expect(cardCounts(mock, 1)).toEqual([withdrawn ? 0 : 1, 1, 0]);
			expect(result).toEqual(withdrawn ? withdrawnCard("aside") : { withdrawn: [], taken: [TAG] });
		} finally {
			credential.resolve("test-key");
			setSessionFile.mockRestore();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ deliverAs: "steer", queue: "steering", busy: true },
		{ deliverAs: "aside", queue: "aside", busy: false },
	] as const)(
		"C7: withdraws a $deliverAs card while its picture is prepared (another run active: $busy)",
		async ({ deliverAs, queue, busy }) => {
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const normalize = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
				if (!images?.length) return images;
				preparing.resolve();
				await release.promise;
				return images;
			});
			const parked = busy ? await createParkedSession() : undefined;
			const { session, manager, mock } = parked ?? (await createSession([]));
			const running = parked && session.prompt("first task");
			let sending: Promise<boolean> | undefined;
			try {
				await parked?.streamStarted;
				sending = session.sendCustomMessage(
					{
						customType: "bridge-card",
						content: [
							{ type: "text", text: TARGET },
							{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
						],
						display: true,
						tag: TAG,
					},
					{ deliverAs, triggerTurn: true },
				);
				await preparing.promise;
				const result = withdraw(session, [TAG], { forInterrupt: true });
				const aborting = session.abort(interrupt);
				release.resolve();
				await aborting;
				await running;
				expect(await sending).toBe(false);
				await session.waitForIdle();
				expect(cardRows(manager)).toEqual([]);
				expect(mock.calls).toHaveLength(busy ? 1 : 0);
				expect(result).toEqual(admittingCard(queue));
			} finally {
				release.resolve();
				normalize.mockRestore();
				await sending;
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it("C8: withdraws a card held for the next turn", async () => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		try {
			await streamStarted;
			await sendCard(session, "nextTurn", TARGET, TAG);
			await sendCard(session, "nextTurn", OTHER, OTHER_TAG);
			const result = withdraw(session, [TAG]);
			await session.abort(interrupt);
			await running;
			await session.waitForIdle();
			await session.prompt("one more prompt");
			expect(mock.calls).toHaveLength(2);
			expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
			expect(cardCounts(mock, -1)).toEqual([0, 1, 0]);
			expect(result).toEqual(withdrawnCard("nextTurn"));
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it("C9: withdraws an aside card an idle ACP session holds for its client's next turn", async () => {
		const { session, manager, mock } = await createSession([]);
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		await sendCard(session, "aside", TARGET, TAG);
		await sendCard(session, "aside", OTHER, OTHER_TAG);
		expect(mock.calls).toHaveLength(0);
		const result = withdraw(session, [TAG]);
		await session.prompt("one more prompt");
		await session.waitForIdle();
		expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
		expect(cardCounts(mock, -1)).toEqual([0, 1, 0]);
		expect(result).toEqual(withdrawnCard("nextTurn"));
	});

	it.each([
		{ asked: true, turns: 1 },
		{ asked: false, turns: 0 },
	])(
		"C10: a next-turn card withdrawn during a session switch stays out when the switch rolls back, and the other gets $turns turns (it asked for one: $asked)",
		async ({ asked, turns }) => {
			const { session, manager, mock, temp, streamStarted } = await createParkedSession();
			const running = session.prompt("first task");
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
				reached.resolve();
				await release.promise;
				throw new Error("forced switch failure");
			});
			let switching: Promise<boolean> | undefined;
			try {
				await streamStarted;
				// A card that asked for no turn waits in the turn of the one sent after it.
				if (!asked) {
					await session.sendCustomMessage(
						{ customType: "bridge-card", content: OTHER, display: true, tag: OTHER_TAG },
						{ deliverAs: "nextTurn" },
					);
				}
				await sendCard(session, "nextTurn", TARGET, TAG);
				if (asked) await sendCard(session, "nextTurn", OTHER, OTHER_TAG);
				switching = session.switchSession(temp.join("target.jsonl"));
				await reached.promise;
				const result = withdraw(session, [TAG]);
				release.resolve();
				await expect(switching).rejects.toThrow("forced switch failure");
				await running;
				await settle(session);
				expect(mock.calls).toHaveLength(1 + turns);
				await session.prompt("one more prompt");
				expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
				expect(cardCounts(mock, -1)).toEqual([0, 1, 0]);
				expect(result).toEqual(withdrawnCard("nextTurn"));
			} finally {
				release.resolve();
				await switching?.catch(() => {});
				setSessionFile.mockRestore();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each(["steer", "nextTurn"] as const)(
		"C11: a card appended to an idle session (%s) keeps its tag in the session file and is not withdrawn",
		async deliverAs => {
			const { session, manager, mock } = await createSession([]);
			await session.sendCustomMessage(
				{ customType: "bridge-card", content: TARGET, display: true, tag: TAG },
				{ deliverAs },
			);
			await session.waitForIdle();
			expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [] });
			expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
			expect(mock.calls).toHaveLength(0);
		},
	);

	it("C12: a card is taken once its own run has started, and is recorded once with its tag", async () => {
		const { session, manager, mock } = await createSession([]);
		const resolving = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		session.agent.getApiKey = () => () => {
			resolving.resolve();
			return credential.promise;
		};
		const sending = sendCard(session, "aside", TARGET, TAG);
		try {
			await withTimeout(resolving.promise, 2_000, "the card's own run did not reach credential resolution");
			expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [TAG] });
			credential.resolve("test-key");
			await sending;
			await session.waitForIdle();
			expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
			expect(mock.calls).toHaveLength(1);
			expect(cardCounts(mock, 0)).toEqual([1, 0, 0]);
			expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [] });
		} finally {
			credential.resolve("test-key");
			await sending;
		}
	});

	it("C13: a card a Stop withdraws while it waits for a compaction gets no turn afterwards", async () => {
		const { session, manager, mock } = await createSession([]);
		const waiting = Promise.withResolvers<void>();
		const compacted = Promise.withResolvers<void>();
		const compaction = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementationOnce(() => {
			waiting.resolve();
			return compacted.promise;
		});
		const sending = sendCard(session, "aside", TARGET, TAG);
		try {
			await waiting.promise;
			const result = withdraw(session, [TAG], { forInterrupt: true });
			const aborting = session.abort(interrupt);
			compacted.resolve();
			await aborting;
			await sending;
			await session.waitForIdle();
			expect(cardRows(manager)).toEqual([]);
			expect(mock.calls).toHaveLength(0);
			expect(result).toEqual(admittingCard("aside"));
		} finally {
			compacted.resolve();
			compaction.mockRestore();
			await sending;
		}
	});

	/** The usage check of the next turn setup, held until its release. */
	interface HeldTurnSetup {
		reached: Promise<AbortSignal>;
		release(): void;
		restore(): void;
	}

	function holdTurnSetup(): HeldTurnSetup {
		const reached = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const check = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(
			async signal => {
				reached.resolve(signal);
				await release.promise;
				return false;
			},
		);
		return { reached: reached.promise, release: () => release.resolve(), restore: () => check.mockRestore() };
	}

	it.each([
		{ deliverAs: "aside", queue: "aside", otherRun: true, abort: false },
		{ deliverAs: "steer", queue: "steering", otherRun: true, abort: false },
		{ deliverAs: "steer", queue: "steering", otherRun: false, abort: true },
		{ deliverAs: "aside", queue: "aside", otherRun: false, abort: false },
	] as const)(
		"C14: withdraws a $deliverAs card while its own turn is prepared (another run starts: $otherRun, aborted: $abort)",
		async ({ deliverAs, queue, otherRun, abort }) => {
			const parked = otherRun ? await createParkedSession() : undefined;
			const { session, manager, mock } = parked ?? (await createSession([]));
			const setup = holdTurnSetup();
			const sending = sendCard(session, deliverAs, TARGET, TAG);
			let other: Promise<unknown> | undefined;
			try {
				await setup.reached;
				if (parked) {
					other = session.agent.prompt("other work");
					await parked.streamStarted;
				}
				expect(withdraw(session, [TAG])).toEqual(admittingCard(queue));
				const aborting = abort ? session.abort(interrupt) : undefined;
				setup.release();
				await aborting;
				await sending;
				if (other) await session.abort(interrupt);
				await other;
				await session.waitForIdle();
				expect(cardRows(manager)).toEqual([]);
				expect(mock.calls).toHaveLength(otherRun ? 1 : 0);
			} finally {
				setup.release();
				setup.restore();
				await sending.catch(() => {});
				if (session.isStreaming) await session.abort(interrupt);
				await other;
			}
		},
	);

	it("C15: withdraws a card that a session switch holds since it ended the card's turn setup, before the switch rolls back", async () => {
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, manager, mock, temp } = await createSession([], undefined, false, {
			onAgentStart: () => {
				preparing.resolve();
				return release.promise;
			},
		});
		const switchReached = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
			switchReached.resolve();
			await releaseSwitch.promise;
			throw new Error("forced switch failure");
		});
		const sending = sendCard(session, "aside", TARGET, TAG, "user");
		let switching: Promise<boolean> | undefined;
		try {
			await preparing.promise;
			switching = session.switchSession(temp.join("target.jsonl"));
			await switchReached.promise;
			release.resolve();
			await setImmediate();
			const result = withdraw(session, [TAG]);
			releaseSwitch.resolve();
			await expect(switching).rejects.toThrow("forced switch failure");
			await sending;
			await session.waitForIdle();
			expect(cardRows(manager)).toEqual([]);
			expect(mock.calls).toHaveLength(0);
			expect(result).toEqual(withdrawnCard("aside"));
		} finally {
			release.resolve();
			releaseSwitch.resolve();
			await switching?.catch(() => {});
			setSessionFile.mockRestore();
			await sending;
		}
	});

	it("C16: withdraws a card that a reload of the extensions holds, and sends the cards beside it once", async () => {
		const { session, manager, mock } = await createSession([]);
		const reloading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const reload = session.reloadAll(async () => {
			reloading.resolve();
			await release.promise;
		}, true);
		let sending: Promise<boolean>[] = [];
		try {
			await reloading.promise;
			sending = [
				sendCard(session, "aside", TARGET, TAG),
				sendCard(session, "aside", OTHER, OTHER_TAG),
				sendCard(session, "aside", TYPED),
			];
			const result = withdraw(session, [TAG], { forInterrupt: true });
			await session.abort(interrupt);
			release.resolve();
			await reload;
			await Promise.all(sending);
			await session.waitForIdle();
			expect(cardRows(manager)).toEqual([
				{ text: OTHER, tag: OTHER_TAG },
				{ text: TYPED, tag: undefined },
			]);
			expect(cardCounts(mock, -1)).toEqual([0, 1, 1]);
			expect(result).toEqual(admittingCard("aside"));
		} finally {
			release.resolve();
			await reload;
			await Promise.allSettled(sending);
		}
	});

	it.each([
		{ first: TARGET, turns: 1 },
		{ first: OTHER, turns: 0 },
	])(
		"C17: a card withdrawn from the turn that two next-turn cards wait for leaves the other $turns turns (sent first, without triggerTurn: $first)",
		async ({ first, turns }) => {
			const streaming = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, manager, mock } = await createSession([
				async () => {
					streaming.resolve();
					await release.promise;
					return { content: ["working"] };
				},
			]);
			const running = session.prompt("first task");
			const parked = Promise.withResolvers<void>();
			const waitForIdle = session.agent.waitForIdle.bind(session.agent);
			try {
				await streaming.promise;
				spyOn(session.agent, "waitForIdle").mockImplementation(() => {
					parked.resolve();
					return waitForIdle();
				});
				const cards = [
					{ content: TARGET, tag: TAG },
					{ content: OTHER, tag: OTHER_TAG },
				];
				if (first === OTHER) cards.reverse();
				for (const [index, card] of cards.entries()) {
					await session.sendCustomMessage(
						{ customType: "bridge-card", display: true, ...card },
						{ deliverAs: "nextTurn", triggerTurn: index === 1 },
					);
				}
				await withTimeout(parked.promise, 10_000, "the cards' turn did not wait for the active run");
				const result = withdraw(session, [TAG]);
				release.resolve();
				await running;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(1 + turns);
				await session.prompt("one more prompt");
				expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
				expect(cardCounts(mock, -1)).toEqual([0, 1, 0]);
				expect(result).toEqual(withdrawnCard("nextTurn"));
			} finally {
				release.resolve();
				await running;
			}
		},
	);

	it.each(["not sent yet", "in flight", "failing"] as const)(
		"C18: a withdrawal ends the preparation of a person's card whose memory recall is %s",
		async recall => {
			const agentStarts: string[] = [];
			const { session, manager, mock } = await createSession([], undefined, false, {
				onAgentStart: prompt => {
					agentStarts.push(prompt);
				},
			});
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const recalls: { text: string; signal: AbortSignal | undefined }[] = [];
			const backend: MemoryBackend = {
				id: "mnemopi",
				async start() {},
				async buildDeveloperInstructions() {
					return undefined;
				},
				async clear() {},
				async enqueue() {},
				async beforeAgentStartPrompt(_session, text, signal) {
					recalls.push({ text, signal });
					reached.resolve();
					await release.promise;
					return undefined;
				},
			};
			const resolveBackend = spyOn(memoryBackend, "resolveMemoryBackend").mockImplementation(async () => {
				if (recall === "in flight") return backend;
				reached.resolve();
				await release.promise;
				if (recall === "failing") throw new Error("the memory backend did not load");
				return backend;
			});
			const sending = session.sendCustomMessage(
				{ customType: "bridge-card", content: TARGET, display: true, attribution: "user", tag: TAG },
				{ triggerTurn: true },
			);
			try {
				await reached.promise;
				const result = withdraw(session, [TAG]);
				release.resolve();
				await expect(sending).resolves.toBe(false);
				await session.waitForIdle();
				expect(recalls.map(({ text, signal }) => [text, signal?.aborted])).toEqual(
					recall === "in flight" ? [[TARGET, true]] : [],
				);
				expect(agentStarts).toEqual([]);
				expect(cardRows(manager)).toEqual([]);
				expect(mock.calls).toHaveLength(0);
				expect(result).toEqual(admittingCard("steering"));
			} finally {
				release.resolve();
				await sending.catch(() => {});
				resolveBackend.mockRestore();
			}
		},
	);

	it.each([
		{ deliverAs: "aside", busy: false, beside: false },
		{ deliverAs: "nextTurn", busy: true, beside: false },
		{ deliverAs: "nextTurn", busy: true, beside: true },
	] as const)(
		"C19: a withdrawal ends the usage check made for a card's turn ($deliverAs, sent during a run: $busy, another card asked for that turn: $beside)",
		async ({ deliverAs, busy, beside }) => {
			const streaming = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, manager, mock } = await createSession([
				async () => {
					streaming.resolve();
					await release.promise;
					return { content: ["working"] };
				},
			]);
			const running = busy ? session.prompt("first task") : undefined;
			if (busy) await streaming.promise;
			const setup = holdTurnSetup();
			const sending = beside
				? session.sendCustomMessage(
						{ customType: "bridge-card", content: TARGET, display: true, tag: TAG },
						{ deliverAs },
					)
				: sendCard(session, deliverAs, TARGET, TAG);
			if (beside) await sendCard(session, deliverAs, OTHER, OTHER_TAG);
			try {
				release.resolve();
				const signal = await setup.reached;
				signal.addEventListener("abort", setup.release);
				const result = withdraw(session, [TAG]);
				expect(signal.aborted).toBe(true);
				expect(await sending).toBe(false);
				await running;
				await session.waitForIdle();
				expect(cardRows(manager)).toEqual(beside ? [{ text: OTHER, tag: OTHER_TAG }] : []);
				expect(mock.calls).toHaveLength(beside ? 2 : busy ? 1 : 0);
				expect(result).toEqual(busy ? withdrawnCard("nextTurn") : admittingCard("aside"));
			} finally {
				setup.release();
				setup.restore();
				await sending;
				await running;
			}
		},
	);

	it.each([
		{ deliverAs: "steer", queue: "steering" },
		{ deliverAs: "aside", queue: "aside" },
	] as const)(
		"C20: a card that its turn's observer withdraws starts no turn ($deliverAs)",
		async ({ deliverAs, queue }) => {
			const { session, manager, mock } = await createSession([]);
			const observed = Promise.withResolvers<void>();
			let result: WithdrawQueuedResult | undefined;
			session.setIrcWakeTurnObserver(() => {
				result = withdraw(session, [TAG]);
				return () => observed.resolve();
			});
			const claimed = await sendCard(session, deliverAs, TARGET, TAG);
			session.setIrcWakeTurnObserver(undefined);
			await session.waitForIdle();
			expect(cardRows(manager)).toEqual([]);
			expect(mock.calls).toHaveLength(0);
			expect(claimed).toBe(false);
			expect(result).toEqual(admittingCard(queue));
			await observed.promise;
		},
	);

	it("C21: a withdrawal takes back both copies of a card that wait in different queues", async () => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		try {
			await streamStarted;
			await sendCard(session, "steer", TARGET, TAG);
			await sendCard(session, "nextTurn", TARGET, TAG);
			const result = withdraw(session, [TAG]);
			await session.abort(interrupt);
			await running;
			await session.waitForIdle();
			await session.prompt("one more prompt");
			expect(cardRows(manager)).toEqual([]);
			expect(cardCounts(mock, -1)).toEqual([0, 0, 0]);
			expect(result).toEqual({
				withdrawn: [...withdrawnCard("steering").withdrawn, ...withdrawnCard("nextTurn").withdrawn],
				taken: [],
			});
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it("C22: a card the model never sees keeps its tag in the session file and is not withdrawn", async () => {
		const { session, manager, mock } = await createSession([]);
		const sending = session.sendCustomMessage(
			{ customType: "bridge-card", content: TARGET, display: true, excludeFromContext: true, tag: TAG },
			{ triggerTurn: true },
		);
		expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [] });
		await sending;
		await session.prompt("one more prompt");
		expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
		expect(mock.calls).toHaveLength(1);
		expect(cardCounts(mock, 0)).toEqual([0, 0, 0]);
	});

	it.each([{ own: false }, { own: true }])(
		"C23: a withdrawal while a run waits out a rate limit (the card started that run: $own)",
		async ({ own }) => {
			const { session, manager, mock } = await createSession([
				{ throw: "429 rate limit exceeded retry-after-ms=60000" },
			]);
			session.setAutoRetryEnabled(true);
			const waiting = Promise.withResolvers<void>();
			const unsubscribe = session.subscribe(event => {
				if (event.type === "auto_retry_start") waiting.resolve();
			});
			const running = own ? sendCard(session, "aside", TARGET, TAG) : session.prompt("first task");
			try {
				await withTimeout(waiting.promise, 10_000, "the run did not wait for the rate limit");
				if (!own) await sendCard(session, "aside", TARGET, TAG);
				expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual(
					own ? { withdrawn: [], taken: [] } : withdrawnCard("aside"),
				);
				await session.abort(interrupt);
				await running;
				await session.waitForIdle();
				expect(cardRows(manager)).toEqual(own ? [{ text: TARGET, tag: TAG }] : []);
				expect(mock.calls).toHaveLength(1);
			} finally {
				unsubscribe();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each(["usage check", "preparation", "wait for the running turn"] as const)(
		"C24: an Esc during the %s of a next-turn card's own turn starts no turn for it, and the next prompt carries it",
		async step => {
			const streaming = Promise.withResolvers<void>();
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let starts = 0;
			const { session, manager, mock } = await createSession(
				[
					() => {
						streaming.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
				],
				undefined,
				false,
				{
					onAgentStart: () => {
						if (++starts !== 2 || step !== "preparation") return;
						preparing.resolve();
						return release.promise;
					},
				},
			);
			const running = session.prompt("first task");
			let setup: HeldTurnSetup | undefined;
			try {
				await streaming.promise;
				let reached: Promise<unknown> = preparing.promise;
				if (step === "usage check") reached = (setup = holdTurnSetup()).reached;
				else if (step === "wait for the running turn") reached = nextIdleWait(session);
				await sendCard(session, "nextTurn", TARGET, TAG);
				await withTimeout(reached, 10_000, `the card's turn did not reach its ${step}`);
				const aborting = session.abort(interrupt);
				setup?.release();
				release.resolve();
				await aborting;
				await running;
				await settle(session);
				expect(mock.calls).toHaveLength(1);
				await session.prompt("one more prompt");
				expect(mock.calls).toHaveLength(2);
				expect(cardCounts(mock, -1)).toEqual([1, 0, 0]);
				expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
			} finally {
				setup?.release();
				setup?.restore();
				release.resolve();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each(["an aside card", "a finished background job"] as const)(
		"C25: a withdrawn next-turn card leaves the running turn its next request with %s",
		async beside => {
			const calling = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const jobs = new AsyncJobManager({});
			const slow: AgentTool = {
				name: "slow",
				label: "Slow",
				description: "Runs until released",
				parameters: type({}),
				execute: async () => {
					calling.resolve();
					await release.promise;
					return { content: [{ type: "text", text: "slow work done" }] };
				},
			};
			const { session, mock } = await createSession(
				[{ content: [{ type: "toolCall", name: "slow", arguments: {} }] }],
				undefined,
				false,
				{ jobs, tools: [slow] },
			);
			const running = session.prompt("first task");
			const waiting = Promise.withResolvers<void>();
			const waitForIdle = session.agent.waitForIdle.bind(session.agent);
			try {
				await calling.promise;
				if (beside === "an aside card") {
					await sendCard(session, "aside", OTHER, OTHER_TAG);
				} else {
					const queued = Promise.withResolvers<void>();
					const enqueue = session.yieldQueue.enqueueWithReceipt.bind(session.yieldQueue);
					spyOn(session.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
						const receipt = enqueue(kind, entry);
						queued.resolve();
						return receipt;
					});
					jobs.register("bash", "build", async () => OTHER, { ownerId: MAIN_AGENT_ID });
					await withTimeout(queued.promise, 10_000, "the job's result did not reach the session");
				}
				spyOn(session.agent, "waitForIdle").mockImplementation(() => {
					waiting.resolve();
					return waitForIdle();
				});
				await sendCard(session, "nextTurn", TARGET, TAG);
				await withTimeout(waiting.promise, 10_000, "the card's turn did not wait for the active run");
				const result = withdraw(session, [TAG]);
				release.resolve();
				await running;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(2);
				expect(cardCounts(mock, 1)).toEqual([0, 1, 0]);
				expect(result).toEqual(withdrawnCard("nextTurn"));
			} finally {
				release.resolve();
				await running;
			}
		},
	);

	it("C27: withdraws a card that joined another card's turn while that turn was prepared", async () => {
		const streaming = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, manager, mock } = await createSession([
			async () => {
				streaming.resolve();
				await release.promise;
				return { content: ["working"] };
			},
		]);
		const running = session.prompt("first task");
		let setup: HeldTurnSetup | undefined;
		try {
			await streaming.promise;
			setup = holdTurnSetup();
			await sendCard(session, "nextTurn", OTHER, OTHER_TAG);
			await setup.reached;
			await session.sendCustomMessage(
				{ customType: "bridge-card", content: TARGET, display: true, tag: TAG },
				{ deliverAs: "nextTurn" },
			);
			const parked = nextIdleWait(session);
			setup.release();
			await parked;
			const result = withdraw(session, [TAG], { forInterrupt: true });
			release.resolve();
			await running;
			await session.waitForIdle();
			expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
			expect(mock.calls).toHaveLength(2);
			expect(cardCounts(mock, 1)).toEqual([0, 1, 0]);
			expect(result).toEqual(withdrawnCard("nextTurn"));
		} finally {
			setup?.release();
			setup?.restore();
			release.resolve();
			await running;
		}
	});

	it("C29: a card that a person's prompt took for its request is taken, and is sent once", async () => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const resolving = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		const running = session.prompt("first task");
		let next: Promise<unknown> | undefined;
		try {
			await streamStarted;
			await session.sendCustomMessage(
				{ customType: "bridge-card", content: TARGET, display: true, tag: TAG },
				{ deliverAs: "nextTurn" },
			);
			await session.abort(interrupt);
			await running;
			session.agent.getApiKey = () => () => {
				resolving.resolve();
				return credential.promise;
			};
			next = session.prompt("one more prompt");
			await withTimeout(resolving.promise, 10_000, "the prompt did not reach credential resolution");
			expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [TAG] });
			credential.resolve("test-key");
			await next;
			expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
			expect(cardCounts(mock, 1)).toEqual([1, 0, 0]);
		} finally {
			credential.resolve("test-key");
			if (session.isStreaming) await session.abort(interrupt);
			await Promise.all([running, next]);
		}
	});

	it("C30: a Stop that withdraws a card gives the card that waited for the same turn no turn, and keeps it", async () => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		try {
			await streamStarted;
			const parked = nextIdleWait(session);
			await session.sendCustomMessage(
				{ customType: "bridge-card", content: TARGET, display: true, tag: TAG },
				{ deliverAs: "nextTurn" },
			);
			await sendCard(session, "nextTurn", OTHER, OTHER_TAG);
			await parked;
			const result = withdraw(session, [TAG], { forInterrupt: true });
			await session.abort(interrupt);
			await running;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			await session.prompt("one more prompt");
			expect(cardCounts(mock, 1)).toEqual([0, 1, 0]);
			expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
			expect(result).toEqual(withdrawnCard("nextTurn"));
		} finally {
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ deliverAs: "steer", step: "usage check", stop: "/compact", withdrawn: false },
		{ deliverAs: "steer", step: "usage check", stop: "a failed session switch", withdrawn: false },
		{ deliverAs: "nextTurn", step: "usage check", stop: "/compact", withdrawn: false },
		{ deliverAs: "nextTurn", step: "usage check", stop: "a failed session switch", withdrawn: false },
		{ deliverAs: "steer", step: "preparation", stop: "/compact", withdrawn: false },
		{ deliverAs: "nextTurn", step: "preparation", stop: "a failed session switch", withdrawn: false },
		{ deliverAs: "steer", step: "usage check", stop: "a failed session switch", withdrawn: true },
		{ deliverAs: "nextTurn", step: "preparation", stop: "/compact", withdrawn: true },
	] as const)(
		"C31: $stop ends the $step of a $deliverAs card's own turn: the card gets its turn afterwards (withdrawn meanwhile: $withdrawn)",
		async ({ deliverAs, step, stop, withdrawn }) => {
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const prepares = step.startsWith("preparation");
			let starts = 0;
			let result: WithdrawQueuedResult | undefined;
			// Runs once the stop has disconnected the session and aborted what the card's turn waits for.
			const disconnected = async () => {
				release.resolve();
				setup?.release();
				await sending;
				if (withdrawn) result = withdraw(session, [TAG]);
			};
			const { session, manager, mock, temp } = await createSession([], undefined, true, {
				beforeCompact: disconnected,
				onAgentStart: () => {
					if (++starts < 3 || !prepares) return;
					preparing.resolve();
					return release.promise;
				},
			});
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			await session.prompt("earlier task");
			await session.prompt("later task");
			// In plan mode only a card that asked for a turn gets one.
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			session.setSessionBeforeSwitchReconciler(disconnected);
			const setup = prepares ? undefined : holdTurnSetup();
			const setSessionFile = failSessionFile(manager);
			const sending = sendCard(session, deliverAs, TARGET, TAG, prepares ? "user" : undefined);
			try {
				await (setup?.reached ?? preparing.promise);
				if (stop === "/compact") {
					await session.compact();
				} else {
					await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
				}
				release.resolve();
				setup?.release();
				await sending;
				await settle(session);
				expect(mock.calls).toHaveLength(withdrawn ? 2 : 3);
				if (withdrawn) await session.prompt("one more prompt");
				expect(cardRows(manager)).toEqual(withdrawn ? [] : [{ text: TARGET, tag: TAG }]);
				expect(cardCounts(mock, 2)).toEqual([withdrawn ? 0 : 1, 0, 0]);
				expect(result).toEqual(withdrawn ? withdrawnCard("aside") : undefined);
			} finally {
				release.resolve();
				setup?.release();
				setup?.restore();
				setSessionFile.mockRestore();
				await sending;
			}
		},
	);

	it.each(["steer", "nextTurn", "aside"] as const)(
		"C34: an Esc during the usage check of a %s card's own turn leaves the card in the transcript once, without a turn",
		async deliverAs => {
			const { session, manager, mock } = await createSession([], undefined, true);
			await session.prompt("earlier task");
			const setup = holdTurnSetup();
			const sending = sendCard(session, deliverAs, TARGET, TAG);
			try {
				await setup.reached;
				const aborting = session.abort(interrupt);
				setup.release();
				await aborting;
				expect(await sending).toBe(false);
				await settle(session);
				expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
				expect(mock.calls).toHaveLength(1);
				await session.prompt("one more prompt");
				expect(cardCounts(mock, -1)).toEqual([1, 0, 0]);
			} finally {
				setup.release();
				setup.restore();
				await sending;
			}
		},
	);

	it.each(["steer", "nextTurn", "aside"] as const)(
		"C35: a %s card sent while a session switch has the agent disconnected gets its turn when the switch has failed",
		async deliverAs => {
			const { session, manager, mock, temp } = await createSession([], undefined, true);
			await session.prompt("earlier task");
			let sent: boolean | undefined;
			session.setSessionBeforeSwitchReconciler(async () => {
				sent = await sendCard(session, deliverAs, TARGET, TAG);
			});
			const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
				throw new Error("forced switch failure");
			});
			try {
				await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
				await settle(session);
				expect(sent).toBe(false);
				expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
				expect(mock.calls).toHaveLength(2);
				expect(cardCounts(mock, -1)).toEqual([1, 0, 0]);
			} finally {
				setSessionFile.mockRestore();
			}
		},
	);

	it.each(["steer", "nextTurn", "aside"] as const)(
		"C37: a %s card that a session_switch handler sends gets its turn in the new session",
		async deliverAs => {
			let send = async (): Promise<void> => {};
			const { session, manager, mock, temp } = await createSession([], undefined, true, { onSwitch: () => send() });
			const target = SessionManager.create(temp.path(), temp.join("sessions"));
			target.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
			await target.ensureOnDisk();
			const targetFile = target.getSessionFile()!;
			await target.close();
			await session.prompt("earlier task");
			let sent: boolean | undefined;
			send = async () => {
				sent = await sendCard(session, deliverAs, TARGET, TAG);
			};
			expect(await session.switchSession(targetFile)).toBe(true);
			await settle(session);
			expect(sent).toBe(false);
			expect(manager.getSessionFile()).toBe(targetFile);
			expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
			expect(mock.calls).toHaveLength(2);
			expect(cardCounts(mock, -1)).toEqual([1, 0, 0]);
		},
	);

	it.each(["steer", "aside"] as const)(
		"C38: a %s card whose turn an Esc stopped gets no turn when its preparation ends only after a later /compact",
		async deliverAs => {
			const { session, manager, mock } = await createSession([], undefined, true, { beforeCompact: async () => {} });
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			await session.prompt("earlier task");
			const setup = holdTurnSetup();
			const sending = sendCard(session, deliverAs, TARGET, TAG);
			try {
				await setup.reached;
				await session.abort(interrupt);
				// A later prompt ends the hold that the Esc puts on waiting asides.
				await session.prompt("later task");
				await session.compact();
				setup.release();
				expect(await sending).toBe(false);
				await settle(session);
				expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
				expect(mock.calls).toHaveLength(2);
				await session.prompt("one more prompt");
				expect(cardCounts(mock, -1)).toEqual([1, 0, 0]);
			} finally {
				setup.release();
				setup.restore();
				await sending;
			}
		},
	);

	it.each([
		{ deliverAs: "steer", withdrawn: false },
		{ deliverAs: "steer", withdrawn: true },
		{ deliverAs: "aside", withdrawn: true },
	] as const)(
		"C39: a $deliverAs card whose usage check ends after an Esc, during a later run, waits for that run as an aside (withdrawn there: $withdrawn)",
		async ({ deliverAs, withdrawn }) => {
			const streaming = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const { session, manager, mock } = await createSession(
				[
					async () => {
						streaming.resolve();
						await finish.promise;
						return { content: ["working"] };
					},
				],
				undefined,
				true,
			);
			const setup = holdTurnSetup();
			const sending = sendCard(session, deliverAs, TARGET, TAG);
			let running: Promise<unknown> | undefined;
			try {
				await setup.reached;
				await session.abort(interrupt);
				running = session.prompt("another task");
				await streaming.promise;
				setup.release();
				expect(await sending).toBe(false);
				const result = withdrawn ? withdraw(session, [TAG]) : undefined;
				finish.resolve();
				await running;
				await settle(session);
				expect(mock.calls).toHaveLength(withdrawn ? 1 : 2);
				expect(cardRows(manager)).toEqual(withdrawn ? [] : [{ text: TARGET, tag: TAG }]);
				expect(cardCounts(mock, -1)).toEqual([withdrawn ? 0 : 1, 0, 0]);
				expect(result).toEqual(withdrawn ? withdrawnCard("aside") : undefined);
			} finally {
				setup.release();
				setup.restore();
				finish.resolve();
				await sending;
				await running;
			}
		},
	);

	it.each(["steer", "aside"] as const)(
		"C40: a %s card whose turn /compact stopped gets no turn when an Esc follows before its preparation has ended",
		async deliverAs => {
			const { session, manager, mock } = await createSession([], undefined, true, { beforeCompact: async () => {} });
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			await session.prompt("earlier task");
			await session.prompt("later task");
			const setup = holdTurnSetup();
			const sending = sendCard(session, deliverAs, TARGET, TAG);
			try {
				await setup.reached;
				await session.compact();
				await session.abort(interrupt);
				setup.release();
				expect(await sending).toBe(false);
				await settle(session);
				expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
				expect(mock.calls).toHaveLength(2);
				await session.prompt("one more prompt");
				expect(cardCounts(mock, -1)).toEqual([1, 0, 0]);
			} finally {
				setup.release();
				setup.restore();
				await sending;
			}
		},
	);

	it("C41: a next-turn card withdrawn during a run leaves that run the turn of an aside that waits in it", async () => {
		const streaming = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, manager, mock } = await createSession([
			async () => {
				streaming.resolve();
				await release.promise;
				return { content: ["working"] };
			},
		]);
		const running = session.prompt("first task");
		try {
			await streaming.promise;
			await sendCard(session, "aside", OTHER, OTHER_TAG);
			const parked = nextIdleWait(session);
			await sendCard(session, "nextTurn", TARGET, TAG);
			await parked;
			const result = withdraw(session, [TAG]);
			release.resolve();
			await running;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(cardCounts(mock, 1)).toEqual([0, 1, 0]);
			expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
			expect(result).toEqual(withdrawnCard("nextTurn"));
		} finally {
			release.resolve();
			await running;
		}
	});

	it.each([
		{ stop: "a failed session switch", kept: true },
		{ stop: "/compact", kept: true },
		{ stop: "/compact without a resume", kept: true },
		{ stop: "/new", kept: false },
	])(
		"C26: $stop stops the run that a next-turn card waits for: the card and an aside of that run are answered: $kept",
		async ({ stop, kept }) => {
			const streaming = Promise.withResolvers<void>();
			const { session, manager, mock, temp } = await createSession(
				[
					{ content: ["earlier answer"] },
					() => {
						streaming.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
				],
				undefined,
				true,
				{ beforeCompact: async () => {} },
			);
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			await session.prompt("earlier task");
			const running = session.prompt("first task");
			try {
				await streaming.promise;
				await sendCard(session, "aside", OTHER, OTHER_TAG);
				const parked = nextIdleWait(session);
				await sendCard(session, "nextTurn", TARGET, TAG);
				await parked;
				if (stop.startsWith("/compact")) {
					await session.compact(undefined, { suppressContinuation: stop !== "/compact" });
				} else if (stop === "/new") {
					await session.newSession();
				} else {
					const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
						throw new Error("forced switch failure");
					});
					await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
					setSessionFile.mockRestore();
				}
				await running;
				await session.waitForIdle();
				const cards = [
					{ text: OTHER, tag: OTHER_TAG },
					{ text: TARGET, tag: TAG },
				];
				expect(cardRows(manager)).toEqual(kept ? cards : []);
				expect(cardCounts(mock, -1)).toEqual(kept ? [1, 1, 0] : [0, 0, 0]);
				if (!kept) expect(mock.calls).toHaveLength(2);
			} finally {
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each([
		{ stop: true, others: 1 },
		{ stop: false, others: 1 },
		{ stop: false, others: 0 },
	])(
		"C28: withdraws an aside card while the turn that it wakes is prepared, beside $others other card, then a Stop: $stop",
		async ({ stop, others }) => {
			const streaming = Promise.withResolvers<void>();
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let starts = 0;
			const { session, manager, mock } = await createSession(
				[
					() => {
						streaming.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
				],
				undefined,
				false,
				{
					onAgentStart: async () => {
						if (++starts !== 2) return;
						preparing.resolve();
						await release.promise;
					},
				},
			);
			let runs = 0;
			session.subscribe(event => {
				if (event.type === "agent_start") runs++;
			});
			const running = session.prompt("first task");
			try {
				await streaming.promise;
				await sendCard(session, "aside", TARGET, TAG);
				if (others) await sendCard(session, "aside", OTHER, OTHER_TAG);
				// The run ends without an Esc, so the asides wake a turn of their own.
				session.agent.abort();
				await withTimeout(preparing.promise, 10_000, "the asides woke no turn");
				const result = withdraw(session, [TAG], { forInterrupt: true });
				const aborting = stop ? session.abort(interrupt) : undefined;
				release.resolve();
				await aborting;
				await running;
				await session.waitForIdle();
				expect(cardRows(manager)).toEqual(others ? [{ text: OTHER, tag: OTHER_TAG }] : []);
				expect(mock.calls).toHaveLength(1 + others);
				expect(runs).toBe(1 + others);
				if (others) expect(cardCounts(mock, 1)).toEqual([0, 1, 0]);
				expect(result).toEqual(withdrawnCard("aside"));
			} finally {
				release.resolve();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each([
		{ wait: "its turn is prepared", switchFails: false },
		{ wait: "its turn is prepared, before a session switch that fails", switchFails: true },
		{ wait: "it waits for a compaction", switchFails: false },
	])(
		"C32: in plan mode, an aside that asked for no turn gets none when the card that woke the session is withdrawn while $wait",
		async ({ wait, switchFails }) => {
			const streaming = Promise.withResolvers<void>();
			const waiting = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const hold = () => {
				waiting.resolve();
				return release.promise;
			};
			const compacts = wait === "it waits for a compaction";
			let starts = 0;
			const { session, manager, mock, temp } = await createSession(
				[
					() => {
						streaming.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
				],
				undefined,
				false,
				{ onAgentStart: () => (++starts === 1 || compacts ? undefined : hold()) },
			);
			const running = session.prompt("first task");
			const setSessionFile = failSessionFile(manager);
			let compaction: { mockRestore(): void } | undefined;
			try {
				await streaming.promise;
				session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
				await sendCard(session, "aside", TARGET, TAG);
				await session.sendCustomMessage(
					{ customType: "bridge-card", content: OTHER, display: true, tag: OTHER_TAG },
					{ deliverAs: "aside" },
				);
				if (compacts) {
					compaction = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementationOnce(
						hold,
					);
				}
				// The run ends without an Esc, so the card wakes the session.
				session.agent.abort();
				await withTimeout(waiting.promise, 10_000, "the card did not wake the session");
				const result = withdraw(session, [TAG]);
				if (switchFails) {
					await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
				}
				// A wake that finds the prompt still admitted when its compaction ends leaves its cards to that prompt.
				if (compacts) await running;
				release.resolve();
				await running;
				await settle(session);
				expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
				expect(mock.calls).toHaveLength(1);
				expect(result).toEqual(withdrawnCard("aside"));
			} finally {
				release.resolve();
				compaction?.mockRestore();
				setSessionFile.mockRestore();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it("C33: a card withdrawn before the turn that it wakes is prepared runs no before_agent_start handler", async () => {
		const streaming = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let starts = 0;
		const { session, manager, mock } = await createSession(
			[
				() => {
					streaming.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
			undefined,
			false,
			{ onAgentStart: () => void starts++ },
		);
		// The wake joins a pending change of the output format before it prepares its turn.
		const formatChange = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			waiting.resolve();
			return release.promise;
		});
		const running = session.prompt("first task");
		try {
			await streaming.promise;
			await sendCard(session, "aside", TARGET, TAG);
			session.agent.abort();
			await withTimeout(waiting.promise, 10_000, "the card did not wake the session");
			const result = withdraw(session, [TAG]);
			release.resolve();
			await running;
			await settle(session);
			expect(starts).toBe(1);
			expect(cardRows(manager)).toEqual([]);
			expect(mock.calls).toHaveLength(1);
			expect(result).toEqual(withdrawnCard("aside"));
		} finally {
			release.resolve();
			formatChange.mockRestore();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ stop: "a failed session switch", handedBack: true },
		{ stop: "/compact", handedBack: true },
		{ stop: "a failed session switch", handedBack: false },
		{ stop: "/compact", handedBack: false },
	] as const)(
		"C42: a card withdrawn from a wake that $stop stops is not shown, and a peer's message beside it keeps its turn (withdrawn after the wake gave it back: $handedBack)",
		async ({ stop, handedBack }) => {
			const streaming = Promise.withResolvers<void>();
			const waiting = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let result: WithdrawQueuedResult | undefined;
			// Runs once the stop has disconnected the session and aborted the wake's preparation.
			const disconnected = async () => {
				release.resolve();
				await setImmediate();
				if (handedBack) result = withdraw(session, [TAG]);
			};
			let starts = 0;
			const { session, manager, mock, temp } = await createSession(
				[
					{ content: ["done"] },
					{ content: ["done"] },
					() => {
						streaming.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
				],
				undefined,
				true,
				{
					beforeCompact: disconnected,
					onAgentStart: () => {
						if (++starts !== 4) return undefined;
						waiting.resolve();
						return release.promise;
					},
				},
			);
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			await session.prompt("earlier task");
			await session.prompt("later task");
			session.setSessionBeforeSwitchReconciler(disconnected);
			const setSessionFile = failSessionFile(manager);
			const running = session.prompt("first task");
			try {
				await streaming.promise;
				await sendCard(session, "aside", TARGET, TAG);
				await session.deliverIrcMessage({ id: "peer-1", from: "Peer", to: "Main", body: "wake", ts: Date.now() });
				// The run ends without an Esc, so the message and the card wake the session.
				session.agent.abort();
				await withTimeout(waiting.promise, 10_000, "nothing woke the session");
				if (!handedBack) result = withdraw(session, [TAG]);
				if (stop === "/compact") {
					await session.compact();
				} else {
					await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
				}
				await running;
				await settle(session);
				expect(cardRows(manager)).toEqual([]);
				expect(mock.calls).toHaveLength(4);
				await session.prompt("one more prompt");
				expect(cardCounts(mock, -1)).toEqual([0, 0, 0]);
				expect(result).toEqual(withdrawnCard("aside"));
				expect(JSON.stringify(mock.calls[3]?.context.messages)).toContain("wake");
			} finally {
				release.resolve();
				setSessionFile.mockRestore();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each(["steer", "followUp", "aside", "nextTurn"] as const)(
		"C43: withdraws a %s card that a session switch holds until it has failed",
		async deliverAs => {
			const { session, manager, mock, temp } = await createSession([], undefined, true);
			await session.prompt("earlier task");
			let result: WithdrawQueuedResult | undefined;
			session.setSessionBeforeSwitchReconciler(async () => {
				await sendCard(session, deliverAs, TARGET, TAG);
				await sendCard(session, deliverAs, OTHER, OTHER_TAG);
				expect(session.queuedMessageCount).toBe(2);
				result = withdraw(session, [TAG]);
				expect(session.queuedMessageCount).toBe(1);
			});
			const setSessionFile = failSessionFile(manager);
			try {
				await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
				await settle(session);
				expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
				expect(mock.calls).toHaveLength(2);
				expect(cardCounts(mock, 1)).toEqual([0, 1, 0]);
				expect(result).toEqual(withdrawnCard("aside"));
			} finally {
				setSessionFile.mockRestore();
			}
		},
	);

	it("C44: withdraws a card that a failed session switch held, while its turn is prepared afterwards", async () => {
		const { session, manager, mock, temp } = await createSession([], undefined, true);
		await session.prompt("earlier task");
		session.setSessionBeforeSwitchReconciler(async () => {
			await sendCard(session, "steer", TARGET, TAG);
		});
		const setSessionFile = failSessionFile(manager);
		const setup = holdTurnSetup();
		try {
			await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
			await withTimeout(setup.reached, 10_000, "the held card got no turn");
			const result = withdraw(session, [TAG]);
			setup.release();
			await settle(session);
			expect(cardRows(manager)).toEqual([]);
			expect(mock.calls).toHaveLength(1);
			expect(result).toEqual(admittingCard("aside"));
		} finally {
			setup.release();
			setup.restore();
			setSessionFile.mockRestore();
		}
	});

	it.each(["the run that the switch stops has not ended", "the switch has loaded the new session"] as const)(
		"C45: withdraws a card without triggerTurn that a session switch holds while %s",
		async phase => {
			const card = { customType: "bridge-card", content: TARGET, display: true, tag: TAG };
			let result: WithdrawQueuedResult | undefined;
			const sendAndWithdraw = async (session: AgentSession): Promise<void> => {
				await session.sendCustomMessage(card);
				expect(cardRows(session.sessionManager)).toEqual([]);
				result = withdraw(session, [TAG]);
			};
			const loaded = phase === "the switch has loaded the new session";
			const streaming = Promise.withResolvers<void>();
			const { session, manager, mock, temp } = await createSession(
				[
					() => {
						streaming.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
				],
				undefined,
				true,
				{ onSwitch: async () => (loaded ? sendAndWithdraw(session) : undefined) },
			);
			const target = SessionManager.create(temp.path(), temp.join("sessions"));
			target.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
			await target.ensureOnDisk();
			const targetFile = target.getSessionFile()!;
			await target.close();
			const running = session.prompt("first task");
			await streaming.promise;
			let sending: Promise<void> | undefined;
			const abortAgent = session.agent.abort.bind(session.agent);
			const stop = spyOn(session.agent, "abort").mockImplementation(reason => {
				if (!loaded) sending ??= sendAndWithdraw(session);
				abortAgent(reason);
			});
			const formerFile = manager.getSessionFile()!;
			try {
				expect(await session.switchSession(targetFile)).toBe(true);
				await sending;
				await running;
				await settle(session);
				expect(cardRows(manager)).toEqual([]);
				await session.prompt("one more prompt");
				expect(cardCounts(mock, -1)).toEqual([0, 0, 0]);
				expect(await Bun.file(formerFile).text()).not.toContain(TARGET);
				expect(result).toEqual(withdrawnCard("aside"));
			} finally {
				stop.mockRestore();
			}
		},
	);

	it("C46: in plan mode, an aside that asked for no turn gets none when the card beside it is withdrawn before their wake", async () => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		await streamStarted;
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		await sendCard(session, "aside", TARGET, TAG);
		await session.sendCustomMessage(
			{ customType: "bridge-card", content: OTHER, display: true, tag: OTHER_TAG },
			{ deliverAs: "aside" },
		);
		// The run ends without an Esc, so the cards wait for the turn that they wake.
		const woken = Promise.withResolvers<void>();
		const queueIdleWake = spyOn(IrcBridge.prototype, "queueIdleWake").mockImplementationOnce(function (
			this: IrcBridge,
			records,
		) {
			this.queueIdleWake(records);
			woken.resolve();
		});
		try {
			session.agent.abort();
			await withTimeout(woken.promise, 10_000, "the card did not wake the session");
			const result = withdraw(session, [TAG]);
			await running;
			await settle(session);
			expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
			expect(mock.calls).toHaveLength(1);
			expect(result).toEqual(withdrawnCard("aside"));
		} finally {
			queueIdleWake.mockRestore();
		}
	});

	it.each([{ joined: false }, { joined: true }])(
		"C47: a next-turn card is taken as soon as the run of its own turn starts (it joined another card's turn: $joined)",
		async ({ joined }) => {
			const streaming = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const waiting = Promise.withResolvers<void>();
			let result: WithdrawQueuedResult | undefined;
			const { session, manager, mock } = await createSession(
				[
					async () => {
						streaming.resolve();
						await finish.promise;
						return { content: ["working"] };
					},
				],
				undefined,
				false,
				{
					onLoad: pi =>
						pi.registerCommand("take-back", {
							handler: async (_args, ctx) => {
								const idle = ctx.waitForIdle();
								waiting.resolve();
								await idle;
								result = ctx.withdrawQueued?.([TAG]);
							},
						}),
				},
			);
			const errors: string[] = [];
			await initializeExtensions(session, {
				reportSendError: (_action, error) => errors.push(error.message),
				reportRuntimeError: error => errors.push(error.error),
			});
			const flushing = Promise.withResolvers<void>();
			const flushed = Promise.withResolvers<void>();
			let flush: { mockRestore(): void } | undefined;
			const running = session.prompt("first task");
			let command: Promise<unknown> | undefined;
			try {
				await streaming.promise;
				if (joined) {
					flush = spyOn(BashRunner.prototype, "flushPending").mockImplementationOnce(async () => {
						flushing.resolve();
						await flushed.promise;
					});
					await sendCard(session, "nextTurn", OTHER, OTHER_TAG);
					await withTimeout(flushing.promise, 10_000, "the card's turn did not begin");
				}
				await session.sendCustomMessage(
					{ customType: "bridge-card", content: TARGET, display: true, tag: TAG },
					{ deliverAs: "nextTurn", triggerTurn: !joined },
				);
				const parked = nextIdleWait(session);
				flushed.resolve();
				await parked;
				// The command waits for the same run as the card's turn and after it, so it goes on right behind the claim.
				command = session.prompt("/take-back");
				await withTimeout(waiting.promise, 10_000, "the command did not wait for the active run");
				finish.resolve();
				await Promise.all([running, command]);
				await settle(session);
				const requests = cardCounts(mock, 1)[0];
				expect({ requests, withdrawn: result?.withdrawn.map(({ tag }) => tag) }).toEqual({
					requests: 1,
					withdrawn: [],
				});
				expect(result).toEqual({ withdrawn: [], taken: [TAG] });
				expect(mock.calls).toHaveLength(2);
				expect(cardRows(manager)).toContainEqual({ text: TARGET, tag: TAG });
				expect(errors).toEqual([]);
			} finally {
				flushed.resolve();
				flush?.mockRestore();
				finish.resolve();
				await Promise.all([running, command]);
			}
		},
	);

	it.each([
		{ deliverAs: "nextTurn", refusal: "another run has the agent", withdrawn: true },
		{ deliverAs: "nextTurn", refusal: "another run has the agent", withdrawn: false },
		{ deliverAs: "nextTurn", refusal: "the run cannot start", withdrawn: true },
		{ deliverAs: "nextTurn", refusal: "the run cannot start", withdrawn: false },
		{ deliverAs: "steer", refusal: "another run has the agent", withdrawn: true },
		{ deliverAs: "aside", refusal: "another run has the agent", withdrawn: true },
	] as const)(
		"C48: a $deliverAs card waits again once the agent refused its run because $refusal (withdrawn then: $withdrawn)",
		async ({ deliverAs, refusal, withdrawn }) => {
			const streaming = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const otherStreaming = Promise.withResolvers<void>();
			const finishOther = Promise.withResolvers<void>();
			const held =
				(reached: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>): MockHandler =>
				async () => {
					reached.resolve();
					await release.promise;
					return { content: ["working"] };
				};
			const busy = refusal === "another run has the agent";
			const ownTurn = deliverAs !== "nextTurn";
			const { session, manager, mock } = await createSession([
				...(ownTurn ? [] : [held(streaming, finish)]),
				...(busy ? [held(otherStreaming, finishOther)] : []),
			]);
			const refused = Promise.withResolvers<WithdrawQueuedResult | undefined>();
			/** Asks for the card back from the moment of the refusal on, until an answer no longer calls it taken. */
			const watchClaims = () => {
				const { prompt } = session.agent;
				return spyOn(session.agent, "prompt").mockImplementation((...args) => {
					const free = !session.agent.state.isStreaming;
					const run: Promise<void> = busy
						? Reflect.apply(prompt, session.agent, args)
						: Promise.reject(new Error("the run cannot start"));
					// The agent takes the card, so no refusal follows: let the values below fail, not the wait.
					if (busy && free && JSON.stringify(args[0]).includes(TARGET)) {
						refused.resolve(withdrawn ? withdraw(session, [TAG]) : undefined);
					}
					void run.catch(async () => {
						let result = withdrawn ? withdraw(session, [TAG]) : undefined;
						// Bounded, because microtasks alone would keep the other run from ending.
						for (let turn = 0; result && result.taken.length > 0 && turn < 100; turn++) {
							await Promise.resolve();
							result = withdraw(session, [TAG]);
						}
						refused.resolve(result);
					});
					return run;
				});
			};
			const setup = ownTurn ? holdTurnSetup() : undefined;
			const running = ownTurn ? undefined : session.prompt("first task");
			let claims: { mockRestore(): void } | undefined;
			let sending: Promise<unknown> | undefined;
			let other: Promise<unknown> | undefined;
			try {
				if (setup) {
					sending = sendCard(session, deliverAs, TARGET, TAG, "user");
					await setup.reached;
					other = session.agent.prompt("another task");
					await otherStreaming.promise;
					setup.release();
					// The session sees the other run before it asks the agent, and the card waits for that run.
					await sending;
					refused.resolve(withdraw(session, [TAG]));
				} else {
					await streaming.promise;
					const parked = nextIdleWait(session);
					sending = sendCard(session, deliverAs, TARGET, TAG);
					await parked;
					claims = watchClaims();
					if (busy) {
						// The last step before the claim that a test can reach: the other run starts there.
						const breakdown = session.getContextBreakdown.bind(session);
						spyOn(session, "getContextBreakdown").mockImplementation(options => {
							if (options?.pendingMessages) other ??= session.agent.prompt("another task");
							return breakdown(options);
						});
					}
					finish.resolve();
				}
				const result = await withTimeout(refused.promise, 10_000, "the agent did not refuse the card's run");
				claims?.mockRestore();
				finishOther.resolve();
				await Promise.all([running, sending, other]);
				await settle(session);
				if (!busy) await session.prompt("one more prompt");
				const back = withdrawnCard(ownTurn ? "aside" : "nextTurn");
				expect(result).toEqual(withdrawn ? back : undefined);
				expect(cardRows(manager)).toEqual(withdrawn ? [] : [{ text: TARGET, tag: TAG }]);
				expect(mock.calls).toHaveLength(ownTurn ? 1 : busy && !withdrawn ? 3 : 2);
				expect(cardCounts(mock, -1)).toEqual([withdrawn ? 0 : 1, 0, 0]);
			} finally {
				claims?.mockRestore();
				setup?.release();
				setup?.restore();
				finish.resolve();
				finishOther.resolve();
				await Promise.all([running, sending, other]);
			}
		},
	);

	it("C49: a listener that hears of one card held by a session switch takes back the card that the switch sends next", async () => {
		let result: WithdrawQueuedResult | undefined;
		const { session, manager, mock, temp } = await createSession([], undefined, true, {
			onSwitch: async () => {
				await session.sendCustomMessage({
					customType: "bridge-card",
					content: OTHER,
					display: true,
					tag: OTHER_TAG,
				});
				await sendCard(session, "steer", TARGET, TAG);
			},
		});
		const target = SessionManager.create(temp.path(), temp.join("sessions"));
		target.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
		await target.ensureOnDisk();
		const targetFile = target.getSessionFile()!;
		await target.close();
		await session.prompt("earlier task");
		session.subscribe(event => {
			if (event.type !== "message_start" || event.message.role !== "custom") return;
			if (event.message.content === OTHER) result = withdraw(session, [TAG]);
		});
		expect(await session.switchSession(targetFile)).toBe(true);
		await settle(session);
		expect(cardRows(manager)).toEqual([{ text: OTHER, tag: OTHER_TAG }]);
		expect(mock.calls).toHaveLength(1);
		expect(result).toEqual(withdrawnCard("aside"));
	});
});
