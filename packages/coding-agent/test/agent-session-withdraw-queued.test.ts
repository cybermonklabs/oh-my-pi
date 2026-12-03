import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	AppendOnlyContextManager,
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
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
import type { SendUserInputResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { PrewalkCoordinator } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as fileMentions from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	resolveConfiguredThinkingLevel,
	toReasoningEffort,
} from "@oh-my-pi/pi-tui/thinking";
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
	TAG,
	tagOf,
	TARGET,
	TYPED,
	type WithdrawQueued,
} from "./fixtures/queued-withdrawal";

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
	const host = session as AgentSession & { withdrawQueued?: WithdrawQueued };
	expect(typeof host.withdrawQueued).toBe("function");
	return host.withdrawQueued!(tags, options);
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
		},
	): Promise<Harness> {
		const temp = (directory = TempDir.createSync("@pi-withdraw-queue-"));
		const storage = (auth = await AuthStorage.create(":memory:"));
		storage.keys.setRuntime("anthropic", "test-key");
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
			transformProviderContext: options?.transformProviderContext,
			streamFn: mock.stream,
			promptCacheKey: options?.inheritedCacheKey,
		});
		let extensionRunner: ExtensionRunner | undefined;
		if (onInput) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("input", async event => {
						await onInput(event.text);
						return undefined;
					});
				},
				temp.path(),
				new EventBus(),
				runtime,
				"hold-input",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, temp.path(), manager, modelRegistry);
		}
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
			modelRegistry,
			extensionRunner,
			thinkingLevel: options?.thinkingLevel,
			providerPromptCacheKeySource: options?.inheritedCacheKey ? "fork" : undefined,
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
	] satisfies readonly { name: string; delivery: Delivery; queue: Queue; skill?: boolean; companion?: boolean }[];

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

	it("does not start auto-prewalk classification after withdrawing during task setup", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, mock } = await createSession([], async () => {
			entered.resolve();
			await release.promise;
		});
		const classify = spyOn(PrewalkCoordinator.prototype, "classifyAuto").mockReturnValue(undefined);
		const sending = sendSessionUserInput(session, TARGET, { tag: TAG });
		try {
			await withTimeout(entered.promise, 2_000, "the tagged input did not reach its input handler");
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
				taken: [],
			});
			release.resolve();
			expect(await sending).toEqual({ handled: "withdrawn" });
			expect(classify).not.toHaveBeenCalled();
			expect(mock.calls).toEqual([]);
			assertTagGone(session);
		} finally {
			release.resolve();
			await sending.catch(() => {});
			classify.mockRestore();
		}
	});

	it.each(["file mention generation", "image normalization"] as const)(
		"does not request a vision description after withdrawing during %s",
		async stage => {
			const { session, mock } = await createSession([]);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const generate = spyOn(fileMentions, "generateFileMentionMessages").mockImplementation(async () => {
				if (stage === "file mention generation") {
					entered.resolve();
					await release.promise;
				}
				return [
					{
						role: "fileMention",
						files: [{ path: "shot.png", content: "", image: { type: "image", data: "", mimeType: "image/png" } }],
						timestamp: Date.now(),
					},
				];
			});
			const normalize = spyOn(SessionProviderBoundary.prototype, "normalizeAgentMessageImages").mockImplementation(
				async <T extends AgentMessage>(message: T) => {
					if (stage === "image normalization" && message.role === "fileMention") {
						entered.resolve();
						await release.promise;
					}
					return message;
				},
			);
			const describeImage = spyOn(
				SessionProviderBoundary.prototype,
				"buildImageDescriptionNotice",
			).mockResolvedValue(undefined);
			const sending = sendSessionUserInput(session, "@shot.png what is in the picture?", { tag: TAG });
			try {
				await entered.promise;
				expect(withdraw(session, [TAG])).toEqual({
					withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
					taken: [],
				});
				release.resolve();
				expect(await sending).toEqual({ handled: "withdrawn" });
				expect(describeImage).not.toHaveBeenCalled();
				expect(mock.calls).toEqual([]);
				assertTagGone(session);
			} finally {
				release.resolve();
				await sending.catch(() => {});
				generate.mockRestore();
				normalize.mockRestore();
				describeImage.mockRestore();
			}
		},
	);

	it("cancels automatic thinking before its request and does not apply its result", async () => {
		const { session, mock } = await createSession([]);
		session.setThinkingLevel(AUTO_THINKING);
		const originalEffort = session.thinkingLevel;
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		const requests: string[] = [];
		const classify = spyOn(autoThinkingClassifier, "classifyDifficulty").mockImplementation(
			async (input, options) => {
				entered.resolve(options.signal);
				await release.promise;
				if (!options.signal?.aborted) requests.push(input.request);
				return Effort.Medium;
			},
		);
		const sending = sendSessionUserInput(session, TARGET, { tag: TAG });
		try {
			const signal = await entered.promise;
			expect(withdraw(session, [TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
				taken: [],
			});
			expect(signal?.aborted).toBe(true);
			release.resolve();
			expect(await sending).toEqual({ handled: "withdrawn" });
			expect(requests).toEqual([]);
			expect(session.thinkingLevel).toBe(originalEffort);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			expect(mock.calls).toEqual([]);
			assertTagGone(session);
		} finally {
			release.resolve();
			await sending.catch(() => {});
			classify.mockRestore();
		}
	});

	it("keeps a withdrawn direct classification out of the competing provider request", async () => {
		const { session, manager, mock } = await createSession([], undefined, true);
		session.setThinkingLevel(AUTO_THINKING);
		const originalEffort = session.thinkingLevel;
		const baseline = effortEntries(manager);
		const effortEvents: (ThinkingLevel | undefined)[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "thinking_level_changed") effortEvents.push(event.thinkingLevel);
		});
		const classify = classifyWithUsage(session.model!, Effort.Low);
		const maintenanceEntered = Promise.withResolvers<void>();
		const releaseMaintenance = Promise.withResolvers<void>();
		const maintain = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		const maintenance = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
			async function (this: SessionMaintenance, messages) {
				maintenanceEntered.resolve();
				await releaseMaintenance.promise;
				return maintain.call(this, messages);
			},
		);
		const competingText = "independent request";
		const beforeProvider = Promise.withResolvers<void>();
		const releaseProvider = Promise.withResolvers<void>();
		const removeGate = session.agent.addBeforeModelCall(async context => {
			if (context.messages.some(message => contentText(message) === competingText)) {
				beforeProvider.resolve();
				await releaseProvider.promise;
			}
		});
		const busy = Promise.withResolvers<void>();
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		const claim = spyOn(session.agent, "prompt");
		let competing: Promise<void> | undefined;
		const wait = spyOn(session.agent, "waitForIdle").mockImplementation(() => {
			if (competing) busy.resolve();
			return waitForIdle();
		});
		const sending = sendSessionUserInput(session, TARGET, { tag: TAG });
		try {
			await withTimeout(maintenanceEntered.promise, 2_000, "the classified prompt did not reach maintenance");
			expect(manager.getEntries()).toContainEqual(
				expect.objectContaining({
					type: "model_usage",
					purpose: "auto-thinking",
					usage: expect.objectContaining({ totalTokens: 4 }),
				}),
			);
			competing = session.agent.prompt(competingText);
			await withTimeout(beforeProvider.promise, 2_000, "the competing turn did not reach the model gate");
			releaseMaintenance.resolve();
			await withTimeout(busy.promise, 2_000, "the tagged prompt did not reach the busy wait");
			expect(claim).toHaveBeenCalledTimes(2);
			expect(withdraw(session, [TAG]).withdrawn).toEqual([
				expect.objectContaining({ tag: TAG, state: "admitting" }),
			]);
			expect(await withTimeout(sending, 2_000, "the withdrawn prompt waited for the competing run")).toEqual({
				handled: "withdrawn",
			});
			expect(session.agent.state.isStreaming).toBe(true);
			expect(claim).toHaveBeenCalledTimes(2);
			expect(mock.calls).toHaveLength(0);
			releaseProvider.resolve();
			await competing;
			expect(mock.calls.map(call => call.options?.reasoning)).toEqual([toReasoningEffort(originalEffort)]);
			expect(mock.calls[0]?.context.messages.map(contentText)).toContain(competingText);
			expect(persistedTranscript(manager)).toContainEqual({ text: competingText, tag: undefined });
			expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
			expect(session.thinkingLevel).toBe(originalEffort);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			expect(effortEvents).toEqual([]);
			expect(effortEntries(manager)).toEqual(baseline);
		} finally {
			releaseMaintenance.resolve();
			releaseProvider.resolve();
			removeGate();
			claim.mockRestore();
			wait.mockRestore();
			maintenance.mockRestore();
			classify.mockRestore();
			unsubscribe();
			await competing;
			await sending;
		}
	});

	it.each([
		{ name: "applies a delivered tagged classification to the request exactly once", selectOff: false },
		{ name: "uses a later explicit off selection while tagged credentials are pending", selectOff: true },
	])("$name", async ({ selectOff }) => {
		const { session, manager, mock } = await createSession([], undefined, true);
		session.setThinkingLevel(AUTO_THINKING);
		const originalEffort = session.thinkingLevel;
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
			expect(session.thinkingLevel).toBe(originalEffort);
			expect(effortEntries(manager)).toEqual(baseline);
			expect(effortEvents).toEqual([]);
			if (selectOff) session.setThinkingLevel(ThinkingLevel.Off);
			credential.resolve("test-key");
			expect(await sending).toEqual({ handled: "prompt" });
			const expected = selectOff ? ThinkingLevel.Off : Effort.Low;
			expect(mock.calls.map(call => [call.options?.reasoning, call.options?.disableReasoning])).toEqual([
				[selectOff ? undefined : Effort.Low, selectOff],
			]);
			expect(mock.calls[0]?.context.messages.map(contentText)).toContain(TARGET);
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
				{ text: TARGET, tag: TAG },
			]);
			expect(session.thinkingLevel).toBe(expected);
			expect(session.autoResolvedThinkingLevel()).toBe(selectOff ? undefined : Effort.Low);
			expect(effortEvents).toEqual([expected]);
			expect(
				effortEntries(manager)
					.slice(baseline.length)
					.map(entry => entry.thinkingLevel),
			).toEqual([expected]);
		} finally {
			credential.resolve("test-key");
			classify.mockRestore();
			unsubscribe();
			await sending;
		}
	});

	it("uses a same-model explicit Off selection made during tagged input emission", async () => {
		const { session, manager, mock } = await createSession([], undefined, true, {
			thinkingLevel: AUTO_THINKING,
			inheritedCacheKey: "inherited-effort-affinity",
		});
		const { agent } = session;
		const model = session.model;
		const baseline = effortEntries(manager).length;
		const effortEvents: (ThinkingLevel | undefined)[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "thinking_level_changed") effortEvents.push(event.thinkingLevel);
		});
		const classify = spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
		const emit = agent.onInputMessagesEmitted!;
		agent.onInputMessagesEmitted = (inputs, replacements) => {
			emit(inputs, replacements);
			if (inputs.some(input => tagOf(input) === TAG)) session.setThinkingLevel(ThinkingLevel.Off);
		};
		try {
			expect(await sendSessionUserInput(session, TARGET, { tag: TAG })).toEqual({ handled: "prompt" });
			expect(session.model).toBe(model);
			expect(mock.calls).toHaveLength(1);
			expect(mock.calls[0]?.context.messages.map(contentText)).toContain(TARGET);
			expect(mock.calls[0]?.options?.reasoning).toBeUndefined();
			expect(mock.calls[0]?.options?.disableReasoning).toBe(true);
			expect(mock.calls[0]?.options?.promptCacheKey).toBeUndefined();
			expect(session.thinkingLevel).toBe(ThinkingLevel.Off);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			expect(effortEvents).toEqual([ThinkingLevel.Off]);
			expect(
				effortEntries(manager)
					.slice(baseline)
					.map(entry => entry.thinkingLevel),
			).toEqual([ThinkingLevel.Off]);
		} finally {
			agent.onInputMessagesEmitted = emit;
			classify.mockRestore();
			unsubscribe();
		}
	});

	it("does not publish a tagged classification when the input is only recorded", async () => {
		const { session, manager, mock } = await createSession([]);
		session.setThinkingLevel(AUTO_THINKING);
		const originalEffort = session.thinkingLevel;
		const baseline = effortEntries(manager);
		const classify = spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
		const removeGate = session.agent.addBeforeModelCall(() => ({ stop: true }));
		try {
			await sendSessionUserInput(session, TARGET, { tag: TAG });
			expect(persistedTranscript(manager)).toContainEqual({ text: TARGET, tag: TAG });
			expect(mock.calls).toEqual([]);
			expect(session.thinkingLevel).toBe(originalEffort);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			expect(effortEntries(manager)).toEqual(baseline);
		} finally {
			removeGate();
			classify.mockRestore();
		}
	});

	it.each([
		{ firstRequest: "carries the original", replaceOriginal: false },
		{ firstRequest: "carries an unrelated input with the same tag", replaceOriginal: true },
	])("applies a recorded tagged classification once when continuing ($firstRequest)", async ({ replaceOriginal }) => {
		const { session, manager, mock } = await createSession([], undefined, true, { thinkingLevel: AUTO_THINKING });
		const { agent } = session;
		const originalEffort = session.thinkingLevel;
		const baseline = effortEntries(manager).length;
		const effortEvents: (ThinkingLevel | undefined)[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "thinking_level_changed") effortEvents.push(event.thinkingLevel);
		});
		const classify = spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
		const removeStop = agent.addBeforeModelCall(() => ({ stop: true }));
		try {
			expect(await sendSessionUserInput(session, TARGET, { tag: TAG })).toEqual({ handled: "prompt" });
			expect(persistedTranscript(manager)).toContainEqual({ text: TARGET, tag: TAG });
			expect(withdraw(session, [TAG], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [] });
			expect(mock.calls).toHaveLength(0);
			expect(session.thinkingLevel).toBe(originalEffort);
			expect(effortEvents).toEqual([]);
			expect(effortEntries(manager)).toHaveLength(baseline);
			removeStop();

			if (replaceOriginal) {
				const removeReplacement = agent.addBeforeModelCall(context => {
					context.messages = context.messages.map(message =>
						message.role === "user" && contentText(message) === TARGET
							? { role: "user", content: OTHER, tag: TAG, timestamp: message.timestamp }
							: message,
					);
				});
				try {
					await agent.continue();
				} finally {
					removeReplacement();
				}
				expect(mock.calls).toHaveLength(1);
				expect(mock.calls[0]?.context.messages.map(contentText)).toContain(OTHER);
				expect(mock.calls[0]?.context.messages.map(contentText)).not.toContain(TARGET);
				expect(mock.calls[0]?.options?.reasoning).toBe(toReasoningEffort(originalEffort));
				expect(effortEvents).toEqual([]);
				expect(effortEntries(manager)).toHaveLength(baseline);
				await agent.prompt(TYPED);
			} else {
				await agent.continue();
			}

			expect(mock.calls.at(-1)?.context.messages.map(contentText)).toContain(TARGET);
			expect(mock.calls.at(-1)?.options?.reasoning).toBe(Effort.Low);
			await agent.prompt("one more request");
			expect(mock.calls.at(-1)?.context.messages.map(contentText)).toContain(TARGET);
			expect(mock.calls.at(-1)?.options?.reasoning).toBe(Effort.Low);
			expect(classify).toHaveBeenCalledTimes(1);
			expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
			expect(effortEvents).toEqual([Effort.Low]);
			expect(
				effortEntries(manager)
					.slice(baseline)
					.map(entry => entry.thinkingLevel),
			).toEqual([Effort.Low]);
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
				{ text: TARGET, tag: TAG },
			]);
		} finally {
			removeStop();
			classify.mockRestore();
			unsubscribe();
		}
	});

	it("keeps the later untagged chillax when the opening request also holds a tagged classification", async () => {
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

	it("does not apply an old tagged classification after a pre-prompt model switch", async () => {
		const { session, manager, mock } = await createSession([]);
		session.setThinkingLevel(AUTO_THINKING);
		const original = session.model!;
		const promoted = getBundledModel("anthropic", "claude-opus-4-6")!;
		const requestedModels: string[] = [];
		const stream = session.agent.streamFn;
		session.agent.streamFn = (model, context, options) => {
			requestedModels.push(model.id);
			return stream(model, context, options);
		};
		const classify = classifyWithUsage(original, Effort.Low);
		const maintenance = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
			() => session.setModelTemporary(promoted, undefined, { ephemeral: true }),
		);
		try {
			await sendSessionUserInput(session, TARGET, { tag: TAG });
			const expected = resolveConfiguredThinkingLevel(promoted, AUTO_THINKING);
			expect(mock.calls.map(call => call.options?.reasoning)).toEqual([toReasoningEffort(expected)]);
			expect(requestedModels).toEqual([promoted.id]);
			expect(mock.calls[0]?.context.messages.map(contentText)).toContain(TARGET);
			expect(persistedTranscript(manager)).toContainEqual({ text: TARGET, tag: TAG });
			expect(session.model?.id).toBe(promoted.id);
			expect(session.thinkingLevel).toBe(expected);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			expect(effortEntries(manager).map(entry => entry.thinkingLevel)).not.toContain(Effort.Low);
			expect(
				manager.getEntries().filter(entry => entry.type === "model_usage" && entry.purpose === "auto-thinking"),
			).toEqual([expect.objectContaining({ model: original.id })]);
		} finally {
			maintenance.mockRestore();
			classify.mockRestore();
		}
	});

	it("keeps the effort for the captured model when the session selects a different model during credentials", async () => {
		const { session, manager, mock } = await createSession([], undefined, true, { thinkingLevel: AUTO_THINKING });
		const original = session.model!;
		const initialEffort = toReasoningEffort(session.thinkingLevel);
		const next = getBundledModel("anthropic", "claude-opus-4-6")!;
		const classify = spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
		const resolving = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		session.agent.getApiKey = () => () => {
			resolving.resolve();
			return credential.promise;
		};
		const models: string[] = [];
		const stream = session.agent.streamFn;
		session.agent.streamFn = (model, context, options) => {
			models.push(model.id);
			return stream(model, context, options);
		};
		const sending = sendSessionUserInput(session, TARGET, { tag: TAG });
		try {
			await withTimeout(resolving.promise, 2_000, "the original draft did not reach credentials");
			session.agent.setModel(next);
			session.setThinkingLevel(ThinkingLevel.Off);
			credential.resolve("test-key");
			expect(await sending).toEqual({ handled: "prompt" });
			await session.agent.prompt("independent next request");
			expect(models).toEqual([original.id, next.id]);
			expect(mock.calls.map(call => [call.options?.reasoning, call.options?.disableReasoning])).toEqual([
				[initialEffort, false],
				[undefined, true],
			]);
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([
				{ text: TARGET, tag: TAG },
			]);
			expect(session.thinkingLevel).toBe(ThinkingLevel.Off);
		} finally {
			credential.resolve("test-key");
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
	])(
		"preserves live output budget at $kind admission and delivery (args: '$args', withdraw: $withdrawAtDelivery)",
		async ({ kind, args, total, withdrawAtDelivery }) => {
			const admissionEntered = Promise.withResolvers<void>();
			const releaseAdmission = Promise.withResolvers<void>();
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
			const assertHardCap = async () => {
				expect(manager.getTurnBudget()).toEqual(oldBudget);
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
				).rejects.toThrow("turn token budget exhausted (11/10 output tokens)");
			};
			const submit = () => {
				const inputAdmission = session.admitQueuedInput(TAG, "steer");
				const options = { inputAdmission, streamingBehavior: "steer" as const };
				const pending =
					kind === "typed"
						? session.prompt(`candidate ${args}`.trimEnd(), { ...options, tag: TAG })
						: session.promptCustomMessage(
								{
									customType: SKILL_PROMPT_MESSAGE_TYPE,
									content: "candidate expanded from skill body +3!",
									details: { args },
									display: true,
									attribution: "user",
									tag: TAG,
								},
								options,
							);
				return pending.finally(() => inputAdmission.finish());
			};
			const preflight = spyOn(session.modelRegistry, "getApiKey").mockImplementationOnce(async () => {
				admissionEntered.resolve();
				await releaseAdmission.promise;
				return "test-key";
			});
			const removeGate = session.agent.addBeforeModelCallHook(async (_signal, context) => {
				if (!context.messages.some(message => contentText(message).includes("candidate"))) return;
				deliveryEntered.resolve();
				await releaseDelivery.promise;
			});
			const admitting = submit();
			let competing: Promise<void> | undefined;
			try {
				await withTimeout(admissionEntered.promise, 2_000, "tagged admission did not reach preflight");
				competing = session.agent.prompt("independent work");
				await withTimeout(competingStarted.promise, 2_000, "competing turn did not reach the provider");
				await assertHardCap();
				expect(withdraw(session, [TAG]).withdrawn).toEqual([
					expect.objectContaining({ tag: TAG, state: "admitting" }),
				]);
				releaseAdmission.resolve();
				await admitting;
				await assertHardCap();

				await submit();
				await assertHardCap();
				releaseCompeting.resolve();
				await withTimeout(deliveryEntered.promise, 2_000, "queued input did not reach the pre-model hold");
				expect(mock.calls).toHaveLength(1);
				await assertHardCap();
				if (withdrawAtDelivery) {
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
						hard: false,
						spent: final?.role === "assistant" ? final.usage.output : 0,
					});
					expect(mock.calls).toHaveLength(2);
					expect(session.messages.map(tagOf)).toContain(TAG);
				}
			} finally {
				preflight.mockRestore();
				removeGate();
				releaseAdmission.resolve();
				releaseCompeting.resolve();
				releaseDelivery.resolve();
				await Promise.all([admitting, competing]);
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

	it.each([
		{
			name: "closes an opening aside wake without a turn when its only input and companion are withdrawn",
			planNotice: false,
		},
		{
			name: "drops generated context for a withdrawn opening aside and sends it on the next actual request",
			planNotice: true,
		},
	])("$name", async ({ planNotice }) => {
		const harness = await createParkedSession([], undefined, planNotice);
		const { session, manager, mock, streamStarted } = harness;
		const planText = "Use a table to record the results.";
		const retainedNotice = expect.objectContaining({
			type: "custom_message",
			customType: "plan-mode-reference",
			content: expect.stringContaining(planText),
		});
		const wakeReached = Promise.withResolvers<readonly AgentMessage[]>();
		const releaseWake = Promise.withResolvers<void>();
		const holdWake = async (messages: readonly AgentMessage[]): Promise<void> => {
			if (!messages.some(message => tagOf(message) === TAG || contentText(message).includes(TARGET))) return;
			wakeReached.resolve(messages);
			await releaseWake.promise;
		};
		const removeGate = planNotice
			? session.agent.addBeforeModelCall(context => holdWake(context.messages))
			: session.agent.addBeforeModelCallHook((_signal, context) => holdWake(context.messages));
		const running = session.prompt("first task");
		try {
			await streamStarted;
			if (planNotice) {
				const url = "local://approved-plan.md";
				const file = resolveLocalUrlToPath(url, {
					getArtifactsDir: () => manager.getArtifactsDir(),
					getSessionId: () => manager.getSessionId(),
				});
				await mkdir(dirname(file), { recursive: true });
				await Bun.write(file, `# Approved plan\n\n${planText}\n`);
				session.setPlanReferencePath(url);
			}
			const target = await queueTarget(session, "aside", { companion: true });
			// Let the stranded aside start a wake instead of folding it at a user interrupt.
			session.agent.abort();
			const wakeMessages = await wakeReached.promise;
			if (planNotice) expect(wakeMessages.map(contentText).join("\n")).toContain(planText);
			expect(mock.calls).toHaveLength(1);
			expect(session.agent.hasQueuedAsides?.()).toBe(false);
			const assistants = () =>
				manager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "assistant");
			const before = assistants();
			expect(before).toHaveLength(1);
			const result = withdraw(session, [TAG], { forInterrupt: true });
			const aborting = session.abort(interrupt);
			releaseWake.resolve();
			await aborting;
			await running;
			await session.waitForIdle();
			expect(result).toEqual({
				withdrawn: [{ tag: TAG, queue: "aside", state: "drained", ...target }],
				taken: [],
			});
			expect(mock.calls).toHaveLength(1);
			expect(assistants()).toEqual(before);
			expect(persistedTranscript(manager).map(message => message.text)).not.toContain(NOTICE);
			if (planNotice) expect(manager.getBranch()).not.toContainEqual(retainedNotice);
			await session.prompt("after the withdrawn wake");
			expect(mock.calls).toHaveLength(2);
			expect(mock.calls[1]?.context.messages.map(contentText)).not.toContain(NOTICE);
			expect(mock.calls[1]?.context.messages.map(contentText)).not.toContain(TARGET);
			if (planNotice) {
				expect(mock.calls[1]?.context.messages.map(contentText).join("\n")).toContain(planText);
				expect(manager.getBranch()).toContainEqual(retainedNotice);
			}
		} finally {
			releaseWake.resolve();
			removeGate();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	it("does not open a turn when an opening aside is withdrawn during credential resolution", async () => {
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
			const target = await queueTarget(session, "aside", { companion: true });
			session.agent.getApiKey =
				() =>
				({ signal }) => {
					credentialStarted.resolve(signal);
					return credential.promise;
				};
			// Stop the first run without an Esc so the stranded aside starts its own wake.
			session.agent.abort();
			const wakeSignal = await credentialStarted.promise;
			expect(mock.calls).toHaveLength(1);
			expect(session.agent.hasQueuedAsides?.()).toBe(false);
			const before = persistedTranscript(manager);
			expect(before.some(message => message.tag === TAG || message.text === NOTICE)).toBe(false);

			const result = withdraw(session, [TAG], { forInterrupt: true });
			const aborting = session.abort(interrupt);
			const abortedBeforeCredential = wakeSignal?.aborted;
			credential.resolve("test-key");
			await aborting;
			await running;
			await session.waitForIdle();

			expect(abortedBeforeCredential).toBe(true);
			expect(result).toEqual({
				withdrawn: [{ tag: TAG, queue: "aside", state: "drained", ...target }],
				taken: [],
			});
			expect(mock.calls).toHaveLength(1);
			expect(turnEvents).toEqual(["turn_start", "turn_end"]);
			expect(persistedTranscript(manager)).toEqual(before);
			assertTagGone(session, target.companions);

			await session.prompt("after the withdrawn wake");
			expect(mock.calls).toHaveLength(2);
			const request = mock.calls[1]?.context.messages.map(contentText).join("\n");
			expect(request).toContain("after the withdrawn wake");
			expect(request).not.toContain(TARGET);
			expect(request).not.toContain(NOTICE);
			expect(turnEvents).toEqual(["turn_start", "turn_end", "turn_start", "turn_end"]);
		} finally {
			credential.resolve("test-key");
			unsubscribe();
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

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

	it("W13: with forInterrupt and an abort, a live-steered tagged input is not recorded or requeued", async () => {
		const streamStarted = Promise.withResolvers<void>();
		const accepted = Promise.withResolvers<string>();
		const harness = await createSession([
			async (_context, options) => {
				const { liveSteering, signal } = options ?? {};
				streamStarted.resolve();
				try {
					if (!liveSteering || !signal) throw new Error("Expected a live steering channel");
					await liveSteering.wait(signal);
					const claim = await liveSteering.claim(signal);
					if (!claim) throw new Error("Provider did not take the tagged steer");
					claim.accept();
					accepted.resolve(JSON.stringify(claim.messages));
					return { content: ["working"], delayMs: 60_000 };
				} catch (error) {
					accepted.reject(error);
					throw error;
				}
			},
		]);
		const { session, mock } = harness;
		const running = session.prompt("first task");
		let aborting: Promise<void> | undefined;
		try {
			await streamStarted.promise;
			await queueInput(session, "steer", TARGET, TAG);
			expect(await accepted.promise).toContain(TARGET);
			const [message] = session.agent.peekLiveSteeredMessages();
			expect(message).toMatchObject({ role: "user", tag: TAG });
			await queueSurvivors(session, "steer");
			const before = mock.calls.length;
			const result = withdraw(session, [TAG], { forInterrupt: true });
			aborting = session.abort(interrupt);
			expect(result).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "liveSteered", message, companions: [] }],
				taken: [],
			});
			assertTagGone(session);
			expectQueuedSurvivors(session, "steer");
			await aborting;
			await running;
			await checkNextPrompt(harness, before);
		} finally {
			if (aborting) await aborting;
			else if (session.isStreaming) await session.abort(interrupt);
			await running;
			await accepted.promise.catch(() => {});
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
});
