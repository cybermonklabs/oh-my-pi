import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Agent, type AgentMessage, ASIDE_MESSAGE_DISCARD } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { SendUserInputResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	assertDelivery,
	assertTagGone,
	contentText,
	type Delivery,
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

	async function createSession(responses: MockHandler[], onInput?: (text: string) => Promise<void>): Promise<Harness> {
		const temp = (directory = TempDir.createSync("@pi-withdraw-queue-"));
		const storage = (auth = await AuthStorage.create(":memory:"));
		storage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(storage, temp.join("models.yml"));
		const manager = SessionManager.inMemory(temp.path());
		const mock = createMockModel({ responses, handler: { content: ["done"] } });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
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
		});
		agent.setSteeringMode("all");
		agent.setFollowUpMode("all");
		return (current = { session, manager, mock, temp });
	}

	/** An abortable stream keeps the first model call open; no timer releases it during the test. */
	async function createParkedSession(tail: MockHandler[] = [], onInput?: (text: string) => Promise<void>) {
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
					const receipted = row.delivery === "aside" && row.companion ? [...target.companions, target.message] : [];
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
					if (row.delivery === "aside" && survivors === "steer") expect(session.agent.hasQueuedAsides?.()).toBe(false);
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

	for (const survivors of ["steer", "aside"] as const) {
		it(`W7: withdraws a tagged aside a deferred wake holds (survivors: ${survivors})`, async () => {
			const poolStreamStarted = Promise.withResolvers<void>();
			const harness = await createParkedSession(
				survivors === "steer"
					? [() => {
							poolStreamStarted.resolve();
							return { content: ["working in the pool"], delayMs: 60_000 };
						}]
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
		const harness = await createSession([async () => {
			firstStarted.resolve();
			await releaseFirst.promise;
			return { content: ["first response"] };
		}]);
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
		const harness = await createParkedSession([async () => {
			wakeStarted.resolve();
			await releaseWake.promise;
			return { content: ["wake response"] };
		}]);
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
			expect(persistedTranscript(manager).filter(message => message.tag === TAG)).toEqual([{ text: resent, tag: TAG }]);
			expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain(resent);
		} finally {
			released.resolve();
			await admission?.catch(() => {});
			if (session.isStreaming) await session.abort(interrupt);
			await running;
		}
	});

	for (const row of [
		{ name: "W11: leaves a tagged input the run dequeued for its next model call in the run and lists it as taken", interrupt: false },
		{ name: "W12: with forInterrupt and an abort, a dequeued tagged input is never sent, recorded or requeued", interrupt: true },
		{ name: "W14: with forInterrupt and an abort, a tagged aside the run drained is not recorded or folded", interrupt: true, aside: true },
	]) {
		it(row.name, async () => {
			const firstStarted = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const harness = await createSession([async () => {
				firstStarted.resolve();
				await releaseFirst.promise;
				return { content: ["first response"] };
			}]);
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
				const target = await queueTarget(session, row.aside ? "aside" : "steer");
				if (!row.aside) await queueSurvivors(session, "steer");
				releaseFirst.resolve();
				await reached.promise;
				expect(mock.calls).toHaveLength(1);
				expect(preparedRequest).toContain(TARGET);
				expect(session.agent.peekSteeringQueue()).toEqual([]);
				expect(persistedTranscript(manager).map(message => message.tag)).not.toContain(TAG);
				if (row.aside) {
					expect(session.agent.hasQueuedAsides?.()).toBe(false);
					await queueSurvivors(session, "steer");
				} else {
					expect(session.agent.peekUndeliveredQueuedMessages().map(tagOf)).toEqual([TAG, undefined, OTHER_TAG]);
				}
				const before = mock.calls.length;
				if (row.interrupt) {
					const result = withdraw(session, [TAG], { forInterrupt: true });
					aborting = session.abort(interrupt);
					expect(result).toEqual({
						withdrawn: [{ tag: TAG, queue: row.aside ? "aside" : "steering", state: row.aside ? "drained" : "dequeued", ...target }],
						taken: [],
					});
					assertTagGone(session);
					expectSurvivors(pendingInput(session));
					release.resolve();
					await aborting;
					await running;
					await checkNextPrompt(harness, before);
				} else {
					expect(withdraw(session, [TAG])).toEqual({ withdrawn: [], taken: [TAG] });
					expect(session.agent.peekUndeliveredQueuedMessages().map(tagOf)).toEqual([TAG, undefined, OTHER_TAG]);
					release.resolve();
					await running;
					await session.waitForIdle();
					const inputs = [TARGET, TYPED, OTHER];
					for (const text of inputs) expect(JSON.stringify(mock.calls[before]?.context.messages)).toContain(text);
					expect(persistedTranscript(manager).filter(message => inputs.includes(message.text))).toEqual([
						{ text: TARGET, tag: TAG }, { text: TYPED, tag: undefined }, { text: OTHER, tag: OTHER_TAG },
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

	it("W13: with forInterrupt and an abort, a live-steered tagged input is not recorded or requeued", async () => {
		const streamStarted = Promise.withResolvers<void>();
		const accepted = Promise.withResolvers<string>();
		const harness = await createSession([async (_context, options) => {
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
		}]);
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
				{ text: TARGET, tag: TAG }, { text: TYPED, tag: undefined }, { text: OTHER, tag: OTHER_TAG },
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
});
