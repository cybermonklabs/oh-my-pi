import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	type AgentTool,
	AppendOnlyContextManager,
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
	type StreamFn,
	ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalAgent } from "@oh-my-pi/pi-coding-agent/eval/agent-bridge";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type {
	SendUserInputResult,
	WithdrawQueuedResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import * as memoryBackend from "@oh-my-pi/pi-coding-agent/memory-backend";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	cfgCompactionEnabled,
	cfgCompactionKeepRecentTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { IRC_DISCARDED_MESSAGE, IRC_HELD_MESSAGE, IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { logger, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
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
import { asGlobalFetch } from "./helpers/fetch-mock";

interface Harness {
	session: AgentSession;
	manager: SessionManager;
	mock: MockModel;
	temp: TempDir;
}

const interrupt = { reason: USER_INTERRUPT_LABEL };
const mentionedSelector = "anthropic/claude-opus-4-6";
const independentSelector = "anthropic/claude-haiku-4-5";
const sessionAgentNotice = "session-agent-notice";

function agentNotices(manager: SessionManager) {
	return manager
		.getBranch()
		.filter(entry => entry.type === "custom_message" && entry.customType === sessionAgentNotice);
}

function effortEntries(manager: SessionManager) {
	return manager.getEntries().filter(entry => entry.type === "thinking_level_change");
}

function classifyWithUsage(model: Model, effort: Effort) {
	return spyOn(autoThinkingClassifier, "classifyDifficulty").mockImplementation(async (_input, options) => {
		options.onUsage?.({
			purpose: "auto-thinking",
			role: "smol",
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 3,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 4,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		return effort;
	});
}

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
			onAgentStart?: (prompt: string) => unknown;
			onSwitch?: () => Promise<void>;
			advisorStreamFn?: StreamFn;
			nativeJudge?: boolean;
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
				tools: [],
			},
			convertToLlm,
			transformContext: options?.transformContext,
			transformProviderContext: options?.transformProviderContext,
			streamFn: mock.stream,
			promptCacheKey: options?.inheritedCacheKey,
		});
		let extensionRunner: ExtensionRunner | undefined;
		const beforeCompact = options?.beforeCompact;
		const onAgentStart = options?.onAgentStart;
		const onSwitch = options?.onSwitch;
		if (onInput || beforeCompact || onAgentStart || onSwitch) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					if (onInput) {
						pi.on("input", async event => {
							await onInput(event.text);
							return undefined;
						});
					}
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
			thinkingLevel: options?.thinkingLevel,
			providerPromptCacheKeySource: options?.inheritedCacheKey ? "fork" : undefined,
			...(options?.advisorStreamFn && {
				advisorConfigs: [{ name: "reviewer", model: "openai/gpt-5.5" }],
				advisorTools: [],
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

	it("W10c: queue admission and non-prewalk dequeue do not run the opener's auto-thinking classifier", async () => {
		const firstReached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, mock, manager } = await createSession(
			[
				async () => {
					firstReached.resolve();
					await release.promise;
					return { content: ["opening answer"] };
				},
			],
			undefined,
			true,
			{ modelId: "claude-sonnet-5-5", thinkingLevel: AUTO_THINKING, nativeJudge: true },
		);
		const judged: string[] = [];
		const transport = spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_input, init) => {
				judged.push(String(init?.body));
				return Response.json({
					model: "jev",
					answers: { level: { type: "choice", choice: "high" } },
					usage: { input_tokens: 8, output_tokens: 2 },
				});
			}),
		);
		const effort = session.thinkingLevel;
		const baseline = effortEntries(manager);
		// Open the run without calling opener setup; only these queue deliveries are under test.
		const running = session.agent.prompt("begin the existing run");
		try {
			await withTimeout(firstReached.promise, 2_000, "the opening request did not start");
			await queueTarget(session, "steer");
			await queueSurvivors(session, "steer");
			await queueInput(session, "aside", "also keep this aside", "aside-survivor");
			await queueInput(session, "followUp", "continue with this follow-up", "follow-up-survivor");
			expect(withdraw(session, [TAG]).withdrawn).toEqual([expect.objectContaining({ tag: TAG, state: "queued" })]);
			release.resolve();
			await running;
			await session.waitForIdle();
			expect(judged).toEqual([]);
			expect(effortEntries(manager)).toEqual(baseline);
			expect(mock.calls.length).toBeGreaterThan(1);
			expect(mock.calls.every(call => call.options?.reasoning === effort)).toBe(true);
			const requests = JSON.stringify(mock.calls.map(call => call.context.messages));
			expect(requests).toContain(OTHER);
			expect(requests).toContain("also keep this aside");
			expect(requests).toContain("continue with this follow-up");
			expect(requests).not.toContain(TARGET);
		} finally {
			release.resolve();
			await running;
			transport.mockRestore();
		}
	});

	it("applies an opening tagged prompt's ordinary classification before provider credentials", async () => {
		const { session, manager, mock } = await createSession([], undefined, true);
		session.setThinkingLevel(AUTO_THINKING);
		const baseline = effortEntries(manager);
		const effortEvents: (ThinkingLevel | undefined)[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "thinking_level_changed") effortEvents.push(event.thinkingLevel);
		});
		const classify = spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
		const resolving = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		session.agent.getApiKey = () => () => {
			resolving.resolve();
			return credential.promise;
		};
		const sending = sendSessionUserInput(session, TARGET, { tag: TAG });
		try {
			await withTimeout(resolving.promise, 2_000, "the tagged prompt did not reach credential resolution");
			expect(session.thinkingLevel).toBe(Effort.Low);
			expect(effortEntries(manager)).toHaveLength(baseline.length + 1);
			expect(effortEvents).toEqual([Effort.Low]);
			credential.resolve("test-key");
			expect(await sending).toEqual({ handled: "prompt" });
			expect(mock.calls.map(call => [call.options?.reasoning, call.options?.disableReasoning])).toEqual([
				[Effort.Low, false],
			]);
			expect(mock.calls[0]?.context.messages.map(contentText)).toContain(TARGET);
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
				{ text: TARGET, tag: TAG },
			]);
			expect(session.thinkingLevel).toBe(Effort.Low);
			expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
			expect(effortEvents).toEqual([Effort.Low]);
			expect(
				effortEntries(manager)
					.slice(baseline.length)
					.map(entry => entry.thinkingLevel),
			).toEqual([Effort.Low]);
		} finally {
			credential.resolve("test-key");
			classify.mockRestore();
			unsubscribe();
			await sending;
		}
	});

	it("applies a queued chillax after an opening prompt's ordinary auto classification", async () => {
		const { session, manager, mock } = await createSession([], undefined, true, {
			modelId: "claude-sonnet-5-5",
			thinkingLevel: AUTO_THINKING,
		});
		const classify = spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.High);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const maintenance = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
			() => {
				reached.resolve();
				return release.promise;
			},
		);
		const sending = sendSessionUserInput(session, TARGET, { tag: TAG });
		const steer = "chillax, then finish the earlier request";
		try {
			await withTimeout(reached.promise, 2_000, "the tagged input did not reach maintenance");
			session.agent.steer({ role: "user", content: steer, timestamp: Date.now() });
			release.resolve();
			expect(await sending).toEqual({ handled: "prompt" });
			expect(mock.calls.map(call => call.options?.reasoning)).toEqual([Effort.Low]);
			expect(
				mock.calls[0]?.context.messages.map(contentText).filter(text => text === TARGET || text === steer),
			).toEqual([TARGET, steer]);
			expect(persistedTranscript(manager)).toContainEqual({ text: TARGET, tag: TAG });
			expect(persistedTranscript(manager)).toContainEqual({ text: steer, tag: undefined });
			expect(effortEntries(manager).at(-1)?.thinkingLevel).toBe(Effort.Low);
		} finally {
			release.resolve();
			maintenance.mockRestore();
			classify.mockRestore();
			await sending;
		}
	});

	it.each([
		{ kind: "typed", delivery: "withdrawn", skill: false, cancel: true, auto: false },
		{ kind: "skill", delivery: "withdrawn", skill: true, cancel: true, auto: true },
		{ kind: "typed", delivery: "delivered", skill: false, cancel: false, auto: false },
		{ kind: "skill", delivery: "delivered", skill: true, cancel: false, auto: true },
	])("keeps $kind chillax provisional through credential resolution ($delivery)", async ({ skill, cancel, auto }) => {
		const firstRequest = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const inheritedKey = "inherited-effort-affinity";
		const { session, manager, mock } = await createSession(
			[
				async () => {
					firstRequest.resolve();
					await releaseFirst.promise;
					return { content: ["first response"] };
				},
			],
			undefined,
			true,
			{
				modelId: "claude-sonnet-5-5",
				inheritedCacheKey: inheritedKey,
				thinkingLevel: auto ? AUTO_THINKING : Effort.High,
			},
		);
		const classify = classifyWithUsage(session.model!, Effort.High);
		const originalEffort = session.thinkingLevel;
		const baseline = effortEntries(manager);
		const effortEvents: (ThinkingLevel | undefined)[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "thinking_level_changed") effortEvents.push(event.thinkingLevel);
		});
		const resolving = Promise.withResolvers<AbortSignal | undefined>();
		const credential = Promise.withResolvers<string>();
		let hold = false;
		session.agent.getApiKey =
			() =>
			({ signal }) => {
				if (!hold) return "test-key";
				resolving.resolve(signal);
				return credential.promise;
			};
		const relaxText = `${TARGET}, chillax`;
		const nextText = "check the next request";
		const running = session.agent.prompt("first task");
		try {
			await withTimeout(firstRequest.promise, 2_000, "the first request did not reach the provider");
			await queueInput(session, "steer", relaxText, TAG, skill);
			await queueInput(session, "steer", OTHER, OTHER_TAG);
			hold = true;
			releaseFirst.resolve();
			const signal = await withTimeout(resolving.promise, 2_000, "the queued inputs did not reach credentials");
			expect(session.thinkingLevel).toBe(originalEffort);
			expect(session.agent.promptCacheKey).toBe(inheritedKey);
			expect(effortEntries(manager)).toEqual(baseline);
			expect(effortEvents).toEqual([]);
			hold = false;
			if (cancel) {
				const result = withdraw(session, [TAG], { forInterrupt: true });
				const aborting = session.abort(interrupt);
				credential.resolve("test-key");
				await aborting;
				await running;
				expect(signal?.aborted).toBe(true);
				expect(result.withdrawn).toEqual([expect.objectContaining({ tag: TAG, state: "dequeued" })]);
				await session.waitForIdle();
				await session.agent.prompt(nextText);
			} else {
				// This steer needs a later request in the same run.
				await queueInput(session, "steer", nextText);
				credential.resolve("test-key");
				await running;
			}
			await session.waitForIdle();

			const effort = cancel ? originalEffort : Effort.Low;
			const key = cancel || auto ? inheritedKey : undefined;
			const contains = (call: (typeof mock.calls)[number], text: string) =>
				call.context.messages.some(message => contentText(message).includes(text));
			const survivor = mock.calls.find(call => contains(call, OTHER));
			const next = mock.calls.find(call => contains(call, nextText));
			expect(survivor?.options).toMatchObject({ reasoning: effort, disableReasoning: false });
			expect(next?.options).toMatchObject({ reasoning: effort, disableReasoning: false });
			expect(survivor?.options?.promptCacheKey).toBe(key);
			expect(next?.options?.promptCacheKey).toBe(key);
			expect(mock.calls.some(call => contains(call, relaxText))).toBe(!cancel);
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual(
				cancel ? [] : [{ text: relaxText, tag: TAG }],
			);
			expect(persistedTranscript(manager).filter(message => message.tag === OTHER_TAG)).toEqual([
				{ text: OTHER, tag: OTHER_TAG },
			]);
			expect(session.thinkingLevel).toBe(effort);
			expect(session.agent.promptCacheKey).toBe(key);
			expect(effortEvents).toEqual(cancel ? [] : [Effort.Low]);
			expect(
				effortEntries(manager)
					.slice(baseline.length)
					.map(entry => entry.thinkingLevel),
			).toEqual(cancel ? [] : [Effort.Low]);
			expect(
				manager.getEntries().some(entry => entry.type === "model_usage" && entry.purpose === "auto-thinking"),
			).toBe(false);
		} finally {
			releaseFirst.resolve();
			credential.resolve("test-key");
			classify.mockRestore();
			unsubscribe();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ selection: "a newer automatic resolution", pinHigh: false },
		{ selection: "a newer explicit High selection", pinHigh: true },
	])("redelivers a retained tagged chillax follow-up after $selection", async ({ pinHigh }) => {
		const firstRequest = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const { session, manager, mock } = await createSession(
			[
				async () => {
					firstRequest.resolve();
					await releaseFirst.promise;
					return { content: ["first response"] };
				},
			],
			undefined,
			true,
			{ modelId: "claude-sonnet-5-5", thinkingLevel: AUTO_THINKING },
		);
		const { agent } = session;
		const classify = spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.High);
		const resolving = Promise.withResolvers<AbortSignal | undefined>();
		const credential = Promise.withResolvers<string>();
		let hold = false;
		agent.getApiKey =
			() =>
			({ signal }) => {
				if (!hold) return "test-key";
				resolving.resolve(signal);
				return credential.promise;
			};
		const relaxText = `${TARGET}, chillax`;
		const running = agent.prompt("first task");
		try {
			await withTimeout(firstRequest.promise, 2_000, "the first request did not reach the provider");
			await queueInput(session, "followUp", relaxText, TAG);
			const original = agent.peekFollowUpQueue().find(message => tagOf(message) === TAG);
			expect(original).toBeDefined();
			hold = true;
			releaseFirst.resolve();
			const signal = await withTimeout(resolving.promise, 2_000, "the follow-up did not reach credentials");
			expect(agent.peekUndeliveredQueuedMessages().some(message => message === original)).toBe(true);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			const aborting = session.abort(interrupt);
			hold = false;
			credential.resolve("test-key");
			await aborting;
			await running;
			expect(signal?.aborted).toBe(true);
			expect(agent.peekFollowUpQueue().find(message => tagOf(message) === TAG)).toBe(original);
			expect(mock.calls).toHaveLength(1);
			expect(persistedTranscript(manager).some(message => message.tag === TAG)).toBe(false);

			if (pinHigh) session.setThinkingLevel(Effort.High);
			await session.prompt(TYPED);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(3);
			expect(mock.calls[1]?.context.messages.map(contentText)).toContain(TYPED);
			expect(mock.calls[1]?.context.messages.map(contentText)).not.toContain(relaxText);
			expect(mock.calls[1]?.options?.reasoning).toBe(Effort.High);
			expect(mock.calls[2]?.context.messages.map(contentText)).toContain(relaxText);
			expect(mock.calls[2]?.options?.reasoning).toBe(pinHigh ? Effort.High : Effort.Low);
			expect(session.thinkingLevel).toBe(pinHigh ? Effort.High : Effort.Low);
			expect(session.autoResolvedThinkingLevel()).toBe(pinHigh ? undefined : Effort.Low);
			expect(classify).toHaveBeenCalledTimes(pinHigh ? 0 : 1);
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
				{ text: relaxText, tag: TAG },
			]);
		} finally {
			releaseFirst.resolve();
			credential.resolve("test-key");
			classify.mockRestore();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ name: "appendOnly=false", appendOnly: false, strip: false },
		{ name: "appendOnly=true", appendOnly: true, strip: false },
		{ name: "appendOnly=true, stripped by provider transform", appendOnly: true, strip: true },
	])("uses the surviving effort owner for equal queued text ($name)", async ({ appendOnly, strip }) => {
		const firstRequest = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const sameText = `${TARGET}, chillax`;
		let stripInput = strip;
		const { session, manager, mock } = await createSession(
			[
				async () => {
					firstRequest.resolve();
					await releaseFirst.promise;
					return { content: ["first response"] };
				},
			],
			undefined,
			true,
			{
				modelId: "claude-sonnet-5-5",
				thinkingLevel: Effort.High,
				transformProviderContext: context =>
					stripInput
						? { ...context, messages: context.messages.filter(message => contentText(message) !== sameText) }
						: context,
			},
		);
		const { agent } = session;
		if (appendOnly) agent.setAppendOnlyContext(new AppendOnlyContextManager());
		const resolving = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		let hold = false;
		agent.getApiKey = () => {
			if (!hold) return "test-key";
			resolving.resolve();
			return credential.promise;
		};
		const running = agent.prompt("first task");
		try {
			await withTimeout(firstRequest.promise, 2_000, "the first request did not reach the provider");
			await queueInput(session, "steer", sameText, TAG);
			hold = true;
			releaseFirst.resolve();
			await withTimeout(resolving.promise, 2_000, "the first tagged input did not reach credentials");
			await queueInput(session, "steer", sameText, OTHER_TAG);
			const withdrawal = session.withdrawQueued([TAG], { forInterrupt: true });
			const aborting = session.abort(interrupt);
			hold = false;
			credential.resolve("test-key");
			await aborting;
			await running;
			expect(withdrawal.withdrawn).toEqual([expect.objectContaining({ tag: TAG, state: "dequeued" })]);
			expect(mock.calls).toHaveLength(1);
			expect(session.thinkingLevel).toBe(Effort.High);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(persistedTranscript(manager).filter(message => message.text === sameText)).toEqual([
				{ text: sameText, tag: OTHER_TAG },
			]);
			const survivingRequest = mock.calls[1]!;
			if (strip) {
				expect(survivingRequest.context.messages.map(contentText)).not.toContain(sameText);
				expect(survivingRequest.options?.reasoning).toBe(Effort.High);
				stripInput = false;
				await agent.prompt("one more request");
				expect(mock.calls[2]?.context.messages.map(contentText)).toContain(sameText);
				expect(mock.calls[2]?.options?.reasoning).toBe(Effort.Low);
			} else {
				expect(survivingRequest.context.messages.map(contentText)).toContain(sameText);
				expect(survivingRequest.options?.reasoning).toBe(Effort.Low);
			}
		} finally {
			releaseFirst.resolve();
			credential.resolve("test-key");
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ kind: "typed", args: "+100", total: 100, withdrawAtDelivery: false },
		{ kind: "typed", args: "+100", total: 100, withdrawAtDelivery: true },
		{ kind: "typed", args: "", total: null, withdrawAtDelivery: true },
		{ kind: "typed", args: "", total: null, withdrawAtDelivery: false },
		{ kind: "skill", args: "+100", total: 100, withdrawAtDelivery: true },
		{ kind: "skill", args: "+100", total: 100, withdrawAtDelivery: false },
		{ kind: "skill", args: "", total: null, withdrawAtDelivery: true },
		{ kind: "skill", args: "", total: null, withdrawAtDelivery: false },
		{ kind: "typed", args: "+1000!", total: 100, newer: "skill", withdrawAtDelivery: false },
		{ kind: "typed", args: "+1000!", total: 100, newer: "skill", withdrawAtDelivery: true },
		{ kind: "skill", args: "+1000!", total: 100, newer: "typed", withdrawAtDelivery: false },
		{ kind: "skill", args: "+1000!", total: 100, newer: "typed", withdrawAtDelivery: true },
	])(
		"keeps the output budget in submission order ($kind '$args', newer: $newer, withdraw: $withdrawAtDelivery)",
		async ({ kind, args, total, newer, withdrawAtDelivery }) => {
			const competingStarted = Promise.withResolvers<void>();
			const releaseCompeting = Promise.withResolvers<void>();
			const deliveryEntered = Promise.withResolvers<void>();
			const releaseDelivery = Promise.withResolvers<void>();
			const { session, manager, mock, temp } = await createSession([
				async () => {
					competingStarted.resolve();
					await releaseCompeting.promise;
					return { content: ["competing response"], usage: { output: 0 } };
				},
			]);
			const oldBudget = { total: 10, spent: 11, hard: true };
			manager.beginTurnBudget(oldBudget.total, true);
			manager.recordEvalSubagentOutput(oldBudget.spent);
			const assertHardCap = async (budget = oldBudget) => {
				expect(manager.getTurnBudget()).toEqual(budget);
				await expect(
					runEvalAgent(
						{ prompt: "Do not start a child" },
						{
							session: {
								cwd: temp.path(),
								hasUI: false,
								settings: session.settings,
								getSessionFile: () => null,
								getSessionSpawns: () => "*",
								getTurnBudget: () => manager.getTurnBudget(),
							},
						},
					),
				).rejects.toThrow(`turn token budget exhausted (${budget.spent}/${budget.total} output tokens)`);
			};
			const submit = (kind: string, args: string, text: string, tag?: string) => {
				const options = { streamingBehavior: "steer" as const };
				return kind === "typed"
					? session.prompt(`${text} ${args}`.trimEnd(), { ...options, tag })
					: session.promptCustomMessage(
							{
								customType: SKILL_PROMPT_MESSAGE_TYPE,
								content: `${text} expanded from skill body +3!`,
								details: { args },
								display: true,
								attribution: "user",
								tag,
							},
							options,
						);
			};
			const removeGate = session.agent.addBeforeModelCallHook(async (_signal, context) => {
				if (!context.messages.some(message => contentText(message).includes("candidate"))) return;
				deliveryEntered.resolve();
				await releaseDelivery.promise;
			});
			const competing = session.agent.prompt("independent work");
			try {
				await withTimeout(competingStarted.promise, 2_000, "competing turn did not reach the provider");
				await submit(kind, args, "older candidate", TAG);
				await assertHardCap();
				if (newer) {
					await submit(newer, "+100!", "newer candidate");
					expect(manager.getTurnBudget()).toEqual({ total: 100, spent: 0, hard: true });
					if (withdrawAtDelivery) {
						expect(withdraw(session, [TAG]).withdrawn).toEqual([
							expect.objectContaining({ tag: TAG, state: "queued" }),
						]);
					}
				}
				releaseCompeting.resolve();
				await withTimeout(deliveryEntered.promise, 2_000, "queued input did not reach the pre-model hold");
				expect(mock.calls).toHaveLength(1);
				if (newer) expect(manager.getTurnBudget()).toEqual({ total: 100, spent: 0, hard: true });
				else await assertHardCap();
				if (withdrawAtDelivery && !newer) {
					const result = withdraw(session, [TAG], { forInterrupt: true });
					const aborting = session.abort(interrupt);
					releaseDelivery.resolve();
					await aborting;
					expect(result.withdrawn).toEqual([expect.objectContaining({ tag: TAG, state: "dequeued" })]);
					expect(mock.calls).toHaveLength(1);
					expect(session.messages.map(tagOf)).not.toContain(TAG);
					await assertHardCap();
				} else {
					releaseDelivery.resolve();
					await competing;
					await session.waitForIdle();
					const final = session.messages.at(-1);
					expect(final?.role).toBe("assistant");
					expect(manager.getTurnBudget()).toEqual({
						total,
						hard: newer !== undefined,
						spent: final?.role === "assistant" ? final.usage.output : 0,
					});
					expect(mock.calls).toHaveLength(2);
					if (newer) {
						const request = mock.calls[1]?.context.messages.map(contentText).join("\n");
						expect(request).toContain("newer candidate");
						if (withdrawAtDelivery) {
							expect(request).not.toContain("older candidate");
							expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
						} else {
							expect(request).toContain("older candidate");
							expect(persistedTranscript(manager).map(message => message.tag)).toContain(TAG);
						}
						const spent = final?.role === "assistant" ? final.usage.output : 0;
						manager.recordEvalSubagentOutput(101 - spent);
						await assertHardCap({ total: 100, spent: 101, hard: true });
					} else {
						expect(session.messages.map(tagOf)).toContain(TAG);
					}
				}
			} finally {
				removeGate();
				releaseCompeting.resolve();
				releaseDelivery.resolve();
				await competing;
			}
		},
	);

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

	it.each(["context hook", "credentials"] as const)(
		"A3: a drained aside does not stamp call state at %s",
		async boundary => {
			const firstReached = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			const releaseContext = Promise.withResolvers<void>();
			const credential = Promise.withResolvers<string>();
			const { session, manager, mock } = await createSession(
				[
					async () => {
						firstReached.resolve();
						await releaseFirst.promise;
						return { content: ["original answer"] };
					},
				],
				undefined,
				true,
			);
			const { agent } = session;
			const schema = type({});
			const originalTool: AgentTool<typeof schema, undefined> = {
				name: "original_tool",
				label: "Original",
				description: "Original provider declaration",
				parameters: schema,
				async execute() {
					return { content: [{ type: "text", text: "original result" }], details: undefined };
				},
			};
			const draftTool = { ...originalTool, name: "aside_only_tool", description: "Unsent aside declaration" };
			agent.setTools([originalTool]);
			manager.appendSessionInit({
				systemPrompt: session.baseSystemPrompt,
				task: "seed task",
				tools: [originalTool.name],
			});
			const inits = () => manager.getEntries().filter(entry => entry.type === "session_init");
			let holdCredential = false;
			const removeHook = agent.addBeforeModelCallHook(async (_signal, context) => {
				if (!context.messages.some(message => tagOf(message) === TAG)) return;
				agent.setSystemPrompt(["changed call prompt"]);
				agent.setTools([originalTool, draftTool]);
				if (boundary === "context hook") {
					reached.resolve();
					await releaseContext.promise;
				} else {
					holdCredential = true;
				}
			});
			const prepared = agent.addBeforeModelCall(context => {
				if (!holdCredential) return;
				expect(context.systemPrompt).toContain("changed call prompt");
				expect(context.tools?.map(tool => tool.name)).toContain(draftTool.name);
			});
			const getKey = agent.getApiKey;
			agent.getApiKey = () => () => {
				if (!holdCredential) return "test-key";
				reached.resolve();
				return credential.promise;
			};
			const running = agent.prompt("start the existing run");
			try {
				await withTimeout(firstReached.promise, 2_000, "the opening provider call did not start");
				const baseline = inits();
				expect(baseline).toHaveLength(1);
				const firstTools = mock.calls[0]?.context.tools;
				expect(firstTools?.map(tool => tool.name)).toEqual([originalTool.name]);
				const target = await queueTarget(session, "aside", { companion: true });
				releaseFirst.resolve();
				await withTimeout(reached.promise, 2_000, `the drained aside did not reach ${boundary}`);
				expect(agent.hasQueuedAsides?.()).toBe(false);
				expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({
					withdrawn: [{ tag: TAG, queue: "aside", state: "drained", ...target }],
					taken: [],
				});
				const stopping = session.abort(interrupt);
				releaseContext.resolve();
				credential.resolve("test-key");
				await stopping;
				await running;
				await session.waitForIdle();
				expect(inits()).toEqual(baseline);
				expect(mock.calls).toHaveLength(1);
				expect(persistedTranscript(manager).map(item => item.tag)).not.toContain(TAG);
				expect(JSON.stringify(manager.getBranch())).not.toContain(NOTICE);
				// The wire ledger could re-declare a tool only if a previous call really sent its definition.
				const definition = agent
					.copySentToolDefinitions()
					.inactiveFor({ declared: [draftTool.name], deferred: [], active: [draftTool.name] }, firstTools!);
				expect(definition).toBeUndefined();

				holdCredential = false;
				await agent.prompt("independent request after withdrawal");
				expect(mock.calls).toHaveLength(2);
				expect(mock.calls[1]?.context.systemPrompt).toContain("changed call prompt");
				expect(mock.calls[1]?.context.tools?.map(tool => tool.name)).toContain(draftTool.name);
				expect(JSON.stringify(mock.calls[1]?.context.messages)).not.toContain(TARGET);
				expect(inits().at(-1)?.systemPrompt).toEqual(["changed call prompt"]);
			} finally {
				releaseFirst.resolve();
				releaseContext.resolve();
				credential.resolve("test-key");
				removeHook();
				prepared();
				agent.getApiKey = getKey;
				await running;
			}
		},
	);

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
				await session.runModeExitTeardown(async () => {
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
					cfgCompactionEnabled.set(session.settings, true);
					cfgCompactionKeepRecentTokens.set(session.settings, 1);
					compacting = session.runIdleCompaction();
					await withTimeout(compactionStarted.promise, 2_000, "idle compaction did not start");
				});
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

	it.each([
		{ label: "drops a stale notice", initiallyDisabled: false, disabled: true, dispose: false },
		{
			label: "announces newly enabled aliases before the aside",
			initiallyDisabled: true,
			disabled: false,
			dispose: false,
		},
		{ label: "announces an unchanged alias only once", initiallyDisabled: false, disabled: false, dispose: false },
		{ label: "reconciles the parked aside at disposal", initiallyDisabled: false, disabled: true, dispose: true },
	])("ACP aside fold $label after canceling the owning prompt", async ({ initiallyDisabled, disabled, dispose }) => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		cfgTaskDisabledAgents.override(session.settings, initiallyDisabled ? ["m1"] : []);
		const running = session.prompt("first client prompt");
		const inserts = spyOn(IrcBridge.prototype, "queueAside");
		const order: string[] = [];
		const unsubscribe = session.agent.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "custom") return;
			if (event.message.customType === "aside-receipt") order.push(`append ${contentText(event.message)}`);
		});
		try {
			await streamStarted;
			const queueNote = async (text: string) => {
				await session.sendCustomMessage(
					{ customType: "aside-receipt", content: text, display: true, attribution: "agent" },
					{ deliverAs: "aside" },
				);
				const note = inserts.mock.calls.at(-1)?.[0][0];
				expect(note).toMatchObject({ content: text });
				Object.defineProperty(note!, ASIDE_MESSAGE_COMMIT, { value: () => order.push(`receipt ${text}`) });
			};
			await queueNote("before");
			await sendSessionUserInput(session, `${TARGET} ^${mentionedSelector}`, { tag: TAG, deliverAs: "aside" });
			await queueNote("after");
			const preview = inserts.mock.calls
				.flatMap(([records]) => records)
				.find(message => message.role === "custom" && message.customType === sessionAgentNotice);
			expect(preview !== undefined).toBe(!initiallyDisabled);
			cfgTaskDisabledAgents.override(session.settings, disabled ? ["m1"] : []);

			await session.abort(interrupt);
			await running;
			expect(session.agent.hasQueuedAsides?.()).toBe(true);
			expect(mock.calls).toHaveLength(1);
			expect(order).toEqual([]);
			expect(readModelMentions(manager.getBranch())).toEqual([]);

			if (dispose) session.beginDispose();
			else await session.prompt("next client prompt");
			await session.waitForIdle();

			expect(order).toEqual(["append before", "receipt before", "append after", "receipt after"]);
			expect(readModelMentions(manager.getBranch())).toEqual([
				expect.objectContaining({ agent: "m1", selector: mentionedSelector }),
			]);
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
				expect.objectContaining({ text: expect.stringContaining(`${TARGET} <model agent="m1"`) }),
			]);
			expect(agentNotices(manager)).toHaveLength(disabled ? 0 : 1);
			if (dispose) {
				expect(mock.calls).toHaveLength(1);
			} else {
				const texts = mock.calls[1]!.context.messages.map(contentText);
				const tagIndex = texts.findIndex(text => text.includes(TARGET));
				const notices = texts.filter(text => text.includes('<system-notice id="session-agents">'));
				expect(tagIndex).toBeGreaterThan(-1);
				expect(notices).toHaveLength(disabled ? 0 : 1);
				if (!disabled) {
					expect(texts.indexOf(notices[0]!)).toBeLessThan(tagIndex);
					expect(notices[0]).toContain("Now available:");
				}
			}
		} finally {
			unsubscribe();
			inserts.mockRestore();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it("restores an ordinary steer on Esc before a mixed batch reaches the transcript", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const { session, manager, mock } = await createSession([
			async () => {
				firstStarted.resolve();
				await releaseFirst.promise;
				return { content: ["first response"] };
			},
		]);
		const stream = session.agent.streamFn;
		let queued: AgentMessage[] | undefined;
		let recorded: AgentMessage[] | undefined;
		let restored: string[] | undefined;
		let aborting: Promise<void> | undefined;
		session.agent.streamFn = (model, context, options) => {
			if (!aborting && context.messages.some(message => contentText(message).includes(TARGET))) {
				queued = session.agent.peekUndeliveredQueuedMessages();
				recorded = session.agent.state.messages.slice();
				restored = session.clearQueue({ forInterrupt: true }).steering.map(message => message.text);
				aborting = session.abort(interrupt);
			}
			return stream(model, context, options);
		};
		const running = session.prompt("first task");
		try {
			await firstStarted.promise;
			await queueInput(session, "steer", TYPED);
			await sendSessionUserInput(session, `${TARGET} ^${mentionedSelector}`, { tag: TAG });
			const [typed, preview, tagged] = session.agent.peekSteeringQueue();
			expect(preview).toMatchObject({ customType: sessionAgentNotice });
			expect(tagged).toMatchObject({ tag: TAG });
			releaseFirst.resolve();
			await running;
			await aborting;
			expect(queued).toEqual([typed, tagged]);
			expect(recorded).not.toContain(typed);
			expect(recorded).not.toContain(tagged);
			expect(restored).toEqual([TYPED]);
			expect(pendingInput(session)).toEqual([]);
			await session.prompt("next prompt after Esc");
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toHaveLength(1);
			expect(persistedTranscript(manager).map(message => message.text)).not.toContain(TYPED);
			expect(session.messages.filter(message => tagOf(message) === TAG)).toHaveLength(1);
			expect(agentNotices(manager)).toHaveLength(1);
			const nextText = mock.calls.at(-1)?.context.messages.map(contentText).join("\n");
			expect(nextText).toContain(TARGET);
			expect(nextText).not.toContain(TYPED);
		} finally {
			releaseFirst.resolve();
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

	it("does not report a drained aside after a session switch joins its disconnected run", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const finishFirst = Promise.withResolvers<void>();
		const asideReached = Promise.withResolvers<AgentMessage[]>();
		const releaseCall = Promise.withResolvers<void>();
		const switchReached = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		const { session, manager, mock, temp } = await createSession([
			async () => {
				firstStarted.resolve();
				await finishFirst.promise;
				return { content: ["first response"] };
			},
		]);
		let calls = 0;
		const removeGate = session.agent.addBeforeModelCallHook(async (_signal, context) => {
			if (calls++ !== 1) return;
			asideReached.resolve(context.messages.slice());
			await releaseCall.promise;
		});
		const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
			switchReached.resolve();
			await releaseSwitch.promise;
			throw new Error("forced switch failure");
		});
		const running = session.prompt("first task");
		let switching: Promise<boolean> | undefined;
		try {
			await firstStarted.promise;
			await sendSessionUserInput(session, `${TARGET} ^${mentionedSelector}`, { tag: TAG, deliverAs: "aside" });
			finishFirst.resolve();
			const prepared = await asideReached.promise;
			expect(prepared.map(tagOf)).toContain(TAG);
			expect(prepared.map(contentText).join("\n")).toContain(mentionedSelector);
			expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [TAG] });
			switching = session.switchSession(temp.join("target.jsonl"));
			releaseCall.resolve();
			await switchReached.promise;
			expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [] });
			expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [] });
			expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			expect(mock.calls).toHaveLength(1);
			releaseSwitch.resolve();
			await expect(switching).rejects.toThrow("forced switch failure");
			await running;
			expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [] });
			expect(readModelMentions(manager.getBranch())).toEqual([]);
			expect(session.getSessionAgents()).toEqual([]);
			expect(agentNotices(manager)).toEqual([]);

			await session.prompt(`new input ^${independentSelector}`);
			expect(readModelMentions(manager.getBranch())).toEqual([
				expect.objectContaining({ agent: "m1", selector: independentSelector }),
			]);
			expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
			const next = mock.calls[1]?.context.messages.map(contentText).join("\n");
			expect(next).toContain(independentSelector);
			expect(next).not.toContain(mentionedSelector);
			expect(next).not.toContain(TARGET);
		} finally {
			finishFirst.resolve();
			releaseCall.resolve();
			releaseSwitch.resolve();
			await switching?.catch(() => {});
			removeGate();
			setSessionFile.mockRestore();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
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

	it("C10: a next-turn card withdrawn during a session switch stays out when the switch rolls back", async () => {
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
			await sendCard(session, "nextTurn", TARGET, TAG);
			await sendCard(session, "nextTurn", OTHER, OTHER_TAG);
			switching = session.switchSession(temp.join("target.jsonl"));
			await reached.promise;
			const result = withdraw(session, [TAG]);
			release.resolve();
			await expect(switching).rejects.toThrow("forced switch failure");
			await running;
			await session.waitForIdle();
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
	});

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

	function holdTurnSetup() {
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
				const result = withdraw(session, [TAG]);
				const aborting = abort ? session.abort(interrupt) : undefined;
				setup.release();
				await aborting;
				await sending;
				if (other) await session.abort(interrupt);
				await other;
				await session.waitForIdle();
				expect(cardRows(manager)).toEqual([]);
				expect(mock.calls).toHaveLength(otherRun ? 1 : 0);
				expect(result).toEqual(admittingCard(queue));
			} finally {
				setup.release();
				setup.restore();
				await sending;
				if (session.isStreaming) await session.abort(interrupt);
				await other;
			}
		},
	);

	it("C15: withdraws a card whose turn a session switch cancelled, before the switch rolls back", async () => {
		const { session, manager, mock, temp } = await createSession([]);
		const setup = holdTurnSetup();
		const switchReached = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
			switchReached.resolve();
			await releaseSwitch.promise;
			throw new Error("forced switch failure");
		});
		const sending = sendCard(session, "aside", TARGET, TAG);
		let switching: Promise<boolean> | undefined;
		try {
			await setup.reached;
			switching = session.switchSession(temp.join("target.jsonl"));
			await switchReached.promise;
			setup.release();
			await setImmediate();
			const result = withdraw(session, [TAG]);
			releaseSwitch.resolve();
			await expect(switching).rejects.toThrow("forced switch failure");
			await sending;
			await session.waitForIdle();
			expect(cardRows(manager)).toEqual([]);
			expect(mock.calls).toHaveLength(0);
			expect(result).toEqual(admittingCard("aside"));
		} finally {
			setup.release();
			releaseSwitch.resolve();
			await switching?.catch(() => {});
			setup.restore();
			setSessionFile.mockRestore();
			await sending;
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
			try {
				await streaming.promise;
				const parked = nextIdleWait(session);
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
				await parked;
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
				onAgentStart: prompt => agentStarts.push(prompt),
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
		{ deliverAs: "aside", busy: false },
		{ deliverAs: "nextTurn", busy: true },
	] as const)(
		"C19: a withdrawal ends the usage check made for a card's turn ($deliverAs, sent during a run: $busy)",
		async ({ deliverAs, busy }) => {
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
			const sending = sendCard(session, deliverAs, TARGET, TAG);
			try {
				release.resolve();
				const signal = await setup.reached;
				signal.addEventListener("abort", setup.release);
				const result = withdraw(session, [TAG]);
				expect(signal.aborted).toBe(true);
				expect(await sending).toBe(false);
				await running;
				await session.waitForIdle();
				expect(cardRows(manager)).toEqual([]);
				expect(mock.calls).toHaveLength(busy ? 1 : 0);
				expect(result).toEqual(busy ? withdrawnCard("nextTurn") : admittingCard("aside"));
			} finally {
				setup.release();
				setup.restore();
				await sending;
				await running;
			}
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

	it("C25: a next-turn card withdrawn during a run leaves that run the turn of an aside that waits in it", async () => {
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
		let setup: ReturnType<typeof holdTurnSetup> | undefined;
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
		{ deliverAs: "steer", stop: "/compact", withdrawn: false },
		{ deliverAs: "steer", stop: "a failed session switch", withdrawn: false },
		{ deliverAs: "nextTurn", stop: "/compact", withdrawn: false },
		{ deliverAs: "nextTurn", stop: "a failed session switch", withdrawn: false },
		{ deliverAs: "steer", stop: "a failed session switch", withdrawn: true },
		{ deliverAs: "nextTurn", stop: "/compact", withdrawn: true },
	] as const)(
		"C31: $stop ends the preparation of a $deliverAs card's own turn: the card waits for a turn afterwards (withdrawn meanwhile: $withdrawn)",
		async ({ deliverAs, stop, withdrawn }) => {
			let result: WithdrawQueuedResult | undefined;
			// Runs once the stop has disconnected the session and aborted the preparation.
			const disconnected = async () => {
				setup.release();
				await sending;
				if (withdrawn) result = withdraw(session, [TAG]);
			};
			const { session, manager, mock, temp } = await createSession([], undefined, true, {
				beforeCompact: disconnected,
			});
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			await session.prompt("earlier task");
			await session.prompt("later task");
			// In plan mode only a card that asked for a turn gets one.
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			session.setSessionBeforeSwitchReconciler(disconnected);
			const setup = holdTurnSetup();
			const setSessionFile = failSessionFile(manager);
			const sending = sendCard(session, deliverAs, TARGET, TAG);
			try {
				await setup.reached;
				if (stop === "/compact") {
					await session.compact();
				} else {
					await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
				}
				await settle(session);
				expect(cardRows(manager)).toEqual(withdrawn ? [] : [{ text: TARGET, tag: TAG }]);
				expect(mock.calls).toHaveLength(withdrawn ? 2 : 3);
				expect(cardCounts(mock, -1)).toEqual([withdrawn ? 0 : 1, 0, 0]);
				expect(result).toEqual(withdrawn ? withdrawnCard("aside") : undefined);
			} finally {
				setup.release();
				setup.restore();
				setSessionFile.mockRestore();
				await sending;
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
			{ onAgentStart: () => starts++ },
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
		"C34: a card withdrawn from a wake that $stop stops is neither shown nor in the log of held messages (withdrawn after the wake gave it back: $handedBack)",
		async ({ stop, handedBack }) => {
			const streaming = Promise.withResolvers<void>();
			const waiting = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const returned = Promise.withResolvers<void>();
			const lines: { reason: string; records: number; ids: string[] }[] = [];
			const debug = spyOn(logger, "debug").mockImplementation(((message: string, fields: (typeof lines)[number]) => {
				if (message !== IRC_HELD_MESSAGE && message !== IRC_DISCARDED_MESSAGE) return;
				lines.push(fields);
				if (fields.reason === "agent-disconnected") returned.resolve();
			}) as typeof logger.debug);
			let result: WithdrawQueuedResult | undefined;
			// Runs once the stop has disconnected the session and aborted the wake's preparation.
			const disconnected = async () => {
				release.resolve();
				await withTimeout(returned.promise, 10_000, "the wake did not give its records back");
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
				expect(lines.map(line => line.reason)).toContain("agent-disconnected");
				expect(lines.map(({ records, ids }) => ({ records, ids }))).toEqual(
					lines.map(() => ({ records: 1, ids: ["peer-1"] })),
				);
			} finally {
				release.resolve();
				debug.mockRestore();
				setSessionFile.mockRestore();
				if (session.isStreaming) await session.abort(interrupt);
				await running;
			}
		},
	);

	it.each([
		{ deliverAs: "steer", withdrawn: false },
		{ deliverAs: "nextTurn", withdrawn: false },
		{ deliverAs: "steer", withdrawn: true },
	] as const)(
		"C35: a $deliverAs card sent while a session switch has the agent disconnected waits for its turn until the switch has failed (withdrawn meanwhile: $withdrawn)",
		async ({ deliverAs, withdrawn }) => {
			const { session, manager, mock, temp } = await createSession([], undefined, true);
			await session.prompt("earlier task");
			// In plan mode only a card that asked for a turn gets one.
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			let result: WithdrawQueuedResult | undefined;
			session.setSessionBeforeSwitchReconciler(async () => {
				await sendCard(session, deliverAs, TARGET, TAG);
				if (withdrawn) result = withdraw(session, [TAG]);
			});
			const setSessionFile = failSessionFile(manager);
			try {
				await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
				await settle(session);
				expect(cardRows(manager)).toEqual(withdrawn ? [] : [{ text: TARGET, tag: TAG }]);
				expect(mock.calls).toHaveLength(withdrawn ? 1 : 2);
				expect(cardCounts(mock, -1)).toEqual([withdrawn ? 0 : 1, 0, 0]);
				expect(result).toEqual(withdrawn ? withdrawnCard("aside") : undefined);
			} finally {
				setSessionFile.mockRestore();
			}
		},
	);

	it("C36: an aside whose turn an Esc stops stays in the transcript when serving the requested model then fails", async () => {
		const { session, manager, mock, streamStarted } = await createParkedSession();
		const running = session.prompt("first task");
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let serving: { mockRestore(): void } | undefined;
		let sending: Promise<unknown> | undefined;
		try {
			await streamStarted;
			// Picked while a run is in flight, so the next turn's setup serves it.
			await session.setModel(getBundledModel("anthropic", "claude-haiku-4-5")!);
			session.agent.abort();
			await running;
			serving = spyOn(SessionTools.prototype, "syncAfterModelChange").mockImplementationOnce(async () => {
				reached.resolve();
				await release.promise;
				throw new Error("the requested model could not be served");
			});
			sending = sendCard(session, "aside", TARGET, TAG);
			await withTimeout(reached.promise, 10_000, "the requested model was not served");
			const aborting = session.abort(interrupt);
			release.resolve();
			await expect(sending).resolves.toBe(false);
			await aborting;
			await settle(session);
			expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
			expect(mock.calls).toHaveLength(1);
		} finally {
			release.resolve();
			serving?.mockRestore();
			await sending?.catch(() => {});
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it.each([
		{ deliverAs: "steer", stop: "a failed session switch" },
		{ deliverAs: "nextTurn", stop: "a failed session switch" },
		{ deliverAs: "aside", stop: "a failed session switch" },
		{ deliverAs: "steer", stop: "/compact" },
		{ deliverAs: "aside", stop: "/compact" },
	] as const)(
		"C37: a $deliverAs card gets its turn when the preparation that $stop stopped ends only after that",
		async ({ deliverAs, stop }) => {
			const { session, manager, mock, temp } = await createSession([], undefined, true, {
				beforeCompact: async () => {},
			});
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			await session.prompt("earlier task");
			await session.prompt("later task");
			// In plan mode only a card that asked for a turn gets one.
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			const setup = holdTurnSetup();
			const setSessionFile = spyOn(manager, "setSessionFile").mockImplementation(async () => {
				setup.release();
				await setImmediate();
				throw new Error("forced switch failure");
			});
			const sending = sendCard(session, deliverAs, TARGET, TAG);
			try {
				await setup.reached;
				if (stop === "/compact") {
					await session.compact();
				} else {
					await expect(session.switchSession(temp.join("target.jsonl"))).rejects.toThrow("forced switch failure");
				}
				setup.release();
				await sending;
				await settle(session);
				expect(cardRows(manager)).toEqual([{ text: TARGET, tag: TAG }]);
				expect(mock.calls).toHaveLength(3);
				expect(cardCounts(mock, -1)).toEqual([1, 0, 0]);
			} finally {
				setup.release();
				setup.restore();
				setSessionFile.mockRestore();
				await sending;
			}
		},
	);

	it.each([
		{ deliverAs: "steer", ends: "during" },
		{ deliverAs: "aside", ends: "during" },
		{ deliverAs: "steer", ends: "after" },
		{ deliverAs: "aside", ends: "after" },
	] as const)(
		"C38: a $deliverAs card whose turn an Esc stopped gets no turn when its preparation ends only $ends a later /compact",
		async ({ deliverAs, ends }) => {
			let release = () => {};
			const { session, manager, mock } = await createSession([], undefined, true, {
				beforeCompact: async () => {
					if (ends === "during") release();
					await setImmediate();
				},
			});
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			await session.prompt("earlier task");
			const setup = holdTurnSetup();
			release = setup.release;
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

	it.each(["steer", "nextTurn", "aside"] as const)(
		"C40: a %s card that a session_switch handler sends gets its turn in the new session",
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
});
