import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * An extension aside sent with `triggerTurn` that no running turn consumes still gets a turn:
 * in plan mode, while an interrupt that stopped something keeps auto-resume suppressed, and when
 * the user interrupts after it was sent. Only an interrupt that stops the aside's own turn while
 * that turn is being prepared folds it. Outside ACP deferral, the run stays open until the
 * promised turn finishes, folds, or is discarded with its transcript. An ACP-deferred aside
 * cannot resume the run: only the client's next prompt can take it.
 */
describe("AgentSession triggerTurn aside", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-aside-trigger-turn-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
		AsyncJobManager.resetForTests();
	});

	interface Harness {
		session: AgentSession;
		mock: MockModel;
		modelRegistry: ModelRegistry;
		/** Every agent_pause and agent_end the session published, in order. */
		runEvents: Array<"pause" | "end">;
	}

	/**
	 * `onSessionStop` runs while the finished run still holds the session: after the loop's last aside poll, before it settles.
	 * `responses` answer the first model requests; later ones answer "Acknowledged.".
	 */
	async function createHarness(
		onSessionStop?: () => Promise<void>,
		responses?: MockResponse[],
		extend?: ExtensionFactory,
	): Promise<Harness> {
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses,
			handler: { content: ["Acknowledged."] },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		settings.setModelRole("default", `${mock.model.provider}/${mock.model.id}`);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		let extensionRunner: ExtensionRunner | undefined;
		if (onSessionStop || extend) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					if (onSessionStop) {
						pi.on("session_stop", async () => {
							await onSessionStop();
						});
					}
					extend?.(pi);
				},
				tempDir.path(),
				new EventBus(),
				runtime,
				"aside-at-session-stop",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		}
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map(),
			extensionRunner,
		});
		const runEvents: Array<"pause" | "end"> = [];
		session.subscribe(event => {
			if (event.type === "agent_pause") runEvents.push("pause");
			if (event.type === "agent_end") runEvents.push("end");
		});
		return { session, mock, modelRegistry, runEvents };
	}

	function card(content: string) {
		return { customType: "ext-card", content, display: false, attribution: "agent" as const };
	}

	/** Waits for loops, prompt setup and scheduled deliveries, not a held admission or a future pooled wake. */
	async function settle(target: AgentSession): Promise<void> {
		do {
			await target.waitForIdle();
			await setImmediate();
		} while (target.isStreaming || target.wakeSources?.queued === true);
	}

	function requestsContaining(mock: MockModel, text: string): number {
		return mock.calls.filter(call => JSON.stringify(call.context.messages).includes(text)).length;
	}

	function persisted(target: AgentSession, text: string): boolean {
		return target.agent.state.messages.some(message => message.role === "custom" && message.content === text);
	}

	interface HeldKeyLookup {
		/** Settles when the held lookup starts. */
		requested: Promise<void>;
		resolve(key: string | undefined): void;
		restore(): void;
	}

	/** Holds the next API-key lookup, which a direct prompt's setup makes before its run starts. */
	function holdNextKeyLookup(modelRegistry: ModelRegistry): HeldKeyLookup {
		const requested = Promise.withResolvers<void>();
		const key = Promise.withResolvers<string | undefined>();
		const spy = spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
			requested.resolve();
			return key.promise;
		});
		return { requested: requested.promise, resolve: key.resolve, restore: () => spy.mockRestore() };
	}

	/**
	 * An Esc that stops something, which is what latches auto-resume suppression: here a
	 * prompt still in setup. An idle Esc stops no run and no queued work, so it suppresses
	 * nothing, and background work keeps waking the session on its own.
	 */
	async function interruptPromptInSetup(target: AgentSession, modelRegistry: ModelRegistry): Promise<void> {
		const keyLookup = holdNextKeyLookup(modelRegistry);
		try {
			const dropped = target.prompt("SETUP_INTERRUPTED", { synthetic: true });
			await keyLookup.requested;
			await target.abort({ reason: USER_INTERRUPT_LABEL });
			keyLookup.resolve("openai-test-key");
			await dropped;
		} finally {
			keyLookup.restore();
		}
	}

	it("gets a turn when the prompt it was sent during is refused before its run", async () => {
		const { session, mock, modelRegistry } = await createHarness();
		// An interrupt whose suppression is still live; the aside is sent after it.
		await interruptPromptInSetup(session, modelRegistry);
		const keyLookup = holdNextKeyLookup(modelRegistry);
		try {
			const refused = session.prompt("SYNTHETIC_SETUP", { synthetic: true });
			await keyLookup.requested;
			expect(session.isStreaming).toBe(true);

			expect(
				await session.sendCustomMessage(card("CARD_DURING_SETUP"), { deliverAs: "aside", triggerTurn: true }),
			).toBe(false);
			keyLookup.resolve(undefined);
			await expect(refused).rejects.toThrow("No API key");
			await settle(session);
		} finally {
			keyLookup.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "CARD_DURING_SETUP")).toBe(1);
	});

	it("gets a turn when an Esc lands in the same setup window", async () => {
		const { session, mock, modelRegistry, runEvents } = await createHarness();
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		const keyLookup = holdNextKeyLookup(modelRegistry);
		try {
			const dropped = session.prompt("SYNTHETIC_SETUP", { synthetic: true });
			await keyLookup.requested;
			await session.sendCustomMessage(card("CARD_BEFORE_ESC"), { deliverAs: "aside", triggerTurn: true });

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			keyLookup.resolve("openai-test-key");
			await dropped;
			await settle(session);
		} finally {
			keyLookup.restore();
		}

		// The Esc dropped the prompt in setup, which never ran: the aside's turn is the only one.
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "CARD_BEFORE_ESC")).toBe(1);
		expect(runEvents).toEqual(["end"]);
	});

	it("gets a turn when it lands after a run's last aside poll, and that run pauses for it", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_AFTER_POLL"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, runEvents, modelRegistry } = harness;
		await interruptPromptInSetup(session, modelRegistry);

		// An extension turn runs with the earlier interrupt's suppression still in effect.
		expect(await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true })).toBe(true);
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_AFTER_POLL")).toBe(1);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("CARD_AFTER_POLL");
		expect(runEvents).toEqual(["pause", "end"]);
	});

	// A broadcast starts no agent: a broadcast leg stranded after the run's last aside poll goes into the conversation
	// without a turn, and that run ends. A peer's direct message stranded the same way keeps its turn, and its run
	// pauses for it.
	it.each([
		{ address: "all", calls: 1, carrying: 0, events: ["end"] },
		{ address: "StrandedChild", calls: 2, carrying: 1, events: ["pause", "end"] },
	])(
		"a message to $address that lands after a run's last aside poll makes $calls model call(s)",
		async ({ address, calls, carrying, events }) => {
			const registry = AgentRegistry.global();
			const body = `stranded-after-poll-${address}`;
			let sent = false;
			const harness = await createHarness(async () => {
				if (sent) return;
				sent = true;
				expect(harness.session.isStreaming).toBe(true);
				const result = await executeSend({ registry, senderId: "StrandedMain" }, { to: address, message: body });
				expect(result.details?.receipts).toEqual([{ to: "StrandedChild", outcome: "injected" }]);
				expect(harness.session.hasQueuedIrcFrom("StrandedMain")).toBe(true);
			});
			registry.register({ id: "StrandedMain", displayName: "StrandedMain", kind: "main", session: null });
			// Its parent is another agent, so the direct message waits in the IRC queue as a broadcast leg does.
			registry.register({
				id: "StrandedChild",
				displayName: "StrandedChild",
				kind: "sub",
				parentId: "OtherParent",
				status: "running",
				session: harness.session,
			});
			try {
				await harness.session.prompt("finish this turn");
				await settle(harness.session);
				expect(sent).toBe(true);
				const records = harness.session.agent.state.messages.filter(
					message =>
						message.role === "custom" &&
						message.customType === "irc:incoming" &&
						JSON.stringify(message.details).includes(body),
				);
				expect(records).toHaveLength(1);
				expect(harness.mock.calls).toHaveLength(calls);
				expect(requestsContaining(harness.mock, body)).toBe(carrying);
				expect(harness.runEvents).toEqual([...events]);
			} finally {
				registry.unregister("StrandedChild");
				registry.unregister("StrandedMain");
			}
		},
	);

	it("in plan mode, an aside without triggerTurn stranded after a run's last aside poll folds, and that run ends", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("PASSIVE_AFTER_POLL"), { deliverAs: "aside" });
		});
		const { session, mock, runEvents } = harness;
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });

		await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		await settle(session);

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "PASSIVE_AFTER_POLL")).toBe(true);
		expect(runEvents).toEqual(["end"]);
	});

	it("at idle under an interrupt's suppression, triggerTurn decides between a turn and a fold", async () => {
		const { session, mock, modelRegistry } = await createHarness();
		await interruptPromptInSetup(session, modelRegistry);

		expect(await session.sendCustomMessage(card("IDLE_PASSIVE"), { deliverAs: "aside" })).toBe(false);
		await settle(session);
		expect(mock.calls).toHaveLength(0);
		expect(persisted(session, "IDLE_PASSIVE")).toBe(true);

		expect(await session.sendCustomMessage(card("IDLE_TRIGGER"), { deliverAs: "aside", triggerTurn: true })).toBe(
			true,
		);
		await settle(session);
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "IDLE_TRIGGER")).toBe(1);
	});

	it("in plan mode, triggerTurn starts a turn at idle like a steer does; without it the aside folds", async () => {
		const { session, mock } = await createHarness();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });

		expect(await session.sendCustomMessage(card("PLAN_PASSIVE"), { deliverAs: "aside" })).toBe(false);
		await settle(session);
		expect(mock.calls).toHaveLength(0);
		expect(persisted(session, "PLAN_PASSIVE")).toBe(true);

		expect(await session.sendCustomMessage(card("PLAN_TRIGGER"), { deliverAs: "aside", triggerTurn: true })).toBe(
			true,
		);
		await settle(session);
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "PLAN_TRIGGER")).toBe(1);
	});

	it("in plan mode, a triggerTurn aside stranded after a run's last aside poll gets a turn and its run pauses for it", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("PLAN_AFTER_POLL"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, runEvents } = harness;
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });

		await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("PLAN_AFTER_POLL");
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("of two sent at once to an idle session after an interrupt, the queued one gets a turn when the first run ends before its aside poll", async () => {
		// The first run fails, so its loop ends without the stop-boundary aside poll that would take the queued aside.
		const { session, mock, modelRegistry } = await createHarness(undefined, [
			{ stopReason: "error", errorMessage: "400 bad request" },
		]);
		await interruptPromptInSetup(session, modelRegistry);

		await Promise.all([
			session.sendCustomMessage(card("FIRST_CARD"), { deliverAs: "aside", triggerTurn: true }),
			session.sendCustomMessage(card("SECOND_CARD"), { deliverAs: "aside", triggerTurn: true }),
		]);
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "FIRST_CARD")).toBeGreaterThan(0);
		expect(requestsContaining(mock, "SECOND_CARD")).toBeGreaterThan(0);
	});

	/** Strands a triggerTurn aside and then an aside without it after the extension turn's last aside poll. */
	async function expectStrandedAsidesInQueueOrder(
		setup: (target: AgentSession, modelRegistry: ModelRegistry) => Promise<void>,
	): Promise<void> {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("TRIGGER_FIRST"), { deliverAs: "aside", triggerTurn: true });
			await harness.session.sendCustomMessage(card("PASSIVE_SECOND"), { deliverAs: "aside" });
		});
		const { session, mock, modelRegistry } = harness;
		await setup(session, modelRegistry);

		await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		const request = JSON.stringify(mock.calls[1]!.context.messages);
		expect(request).toContain("PASSIVE_SECOND");
		expect(request.indexOf("TRIGGER_FIRST")).toBeGreaterThan(-1);
		expect(request.indexOf("TRIGGER_FIRST")).toBeLessThan(request.indexOf("PASSIVE_SECOND"));
		const persistedOrder = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message")
			.map(entry => entry.content);
		expect(persistedOrder).toEqual(["EXTENSION_TURN", "TRIGGER_FIRST", "PASSIVE_SECOND"]);
	}

	it("after an earlier interrupt, an aside without triggerTurn queued behind one with it rides that turn in queue order", async () => {
		await expectStrandedAsidesInQueueOrder(interruptPromptInSetup);
	});

	it("in plan mode, an aside without triggerTurn queued behind one with it rides that turn in queue order", async () => {
		await expectStrandedAsidesInQueueOrder(async target => {
			target.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		});
	});

	it("after an earlier interrupt, an aside without triggerTurn behind a peer message whose wake is held folds without a turn", async () => {
		const registry = AgentRegistry.global();
		registry.register({
			id: "HoldRecipient",
			displayName: "task",
			kind: "sub",
			parentId: "HoldParent",
			session: null,
		});
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.deliverIrcMessage({
				id: "peer-note",
				from: "HoldPeer",
				to: "HoldRecipient",
				body: "HOLD_PEER_NOTE",
				ts: Date.now(),
			});
			await harness.session.sendCustomMessage(card("PASSIVE_BEHIND_PEER"), { deliverAs: "aside" });
		});
		const { session, mock, modelRegistry } = harness;
		try {
			await interruptPromptInSetup(session, modelRegistry);
			const releaseHold = session.holdIrcWakes();
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await settle(session);

			// The held peer message waits for a turn of its own; the aside that rode its wake folds.
			expect(mock.calls).toHaveLength(1);
			expect(persisted(session, "PASSIVE_BEHIND_PEER")).toBe(true);
			expect(session.hasPendingMessages).toBe(true);

			releaseHold();
			await settle(session);
			expect(session.hasPendingMessages).toBe(false);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("HOLD_PEER_NOTE");
		} finally {
			registry.unregister("HoldRecipient");
		}
	});

	it("gets its turn when an Esc lands while that turn waits for a work-pool yield change", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_BEFORE_ESC"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, runEvents } = harness;
		// The stranded aside's turn joins a pending work-pool yield change before it starts: hold that change.
		const turnWaiting = Promise.withResolvers<void>();
		const yieldChange = Promise.withResolvers<void>();
		const yieldSpy = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			turnWaiting.resolve();
			return yieldChange.promise;
		});
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await turnWaiting.promise;

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			yieldChange.resolve();
			await extensionTurn;
			await setImmediate();
			await settle(session);
		} finally {
			yieldChange.resolve();
			yieldSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_BEFORE_ESC")).toBe(1);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("CARD_BEFORE_ESC");
		// The run paused for the turn the aside asked for; that turn ends it.
		expect(runEvents).toEqual(["pause", "end"]);
		expect(session.isRunActive).toBe(false);
	});

	it("in an ACP session, one sent before a switch that rolls back waits for the client's next turn", async () => {
		const { session, mock } = await createHarness();
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		// The aside's image normalization holds it until the switch below has changed the session generation.
		// Prompts normalize too, with no images: those pass straight through.
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		// The switch changes the session generation, then fails and restores it.
		const switchPaused = Promise.withResolvers<void>();
		const failSwitch = Promise.withResolvers<void>();
		const setSessionFileSpy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			switchPaused.resolve();
			await failSwitch.promise;
			throw new Error("forced switch failure");
		});
		try {
			const sent = session.sendCustomMessage(
				{
					customType: "ext-card",
					content: [
						{ type: "text", text: "LATE_CARD" },
						{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
					],
					display: false,
					attribution: "agent",
				},
				{ deliverAs: "aside", triggerTurn: true },
			);
			await normalizeStarted.promise;
			const switched = session.switchSession(path.join(tempDir.path(), "target.jsonl"));
			await switchPaused.promise;
			await expect(session.prompt("CLIENT_SETUP", { throwOnDrop: true })).rejects.toBeInstanceOf(PromptDroppedError);
			releaseNormalize.resolve();
			await setImmediate();
			failSwitch.resolve();
			await expect(switched).rejects.toThrow("forced switch failure");
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			failSwitch.resolve();
			setSessionFileSpy.mockRestore();
			normalizeSpy.mockRestore();
		}
		expect(mock.calls).toHaveLength(0);

		await session.prompt("CLIENT_TURN");
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "LATE_CARD")).toBe(1);
	});

	interface HeldWorkPoolYieldWait {
		/** Settles when a wake turn starts to wait for the work-pool yield change. */
		reached: Promise<void>;
		release(): void;
		restore(): void;
	}

	/** Holds every wake turn in its work-pool yield wait, the window before it starts the turn. */
	function holdWorkPoolYieldWait(target: AgentSession): HeldWorkPoolYieldWait {
		const reached = Promise.withResolvers<void>();
		const change = Promise.withResolvers<void>();
		const spy = spyOn(target, "whenWorkPoolYieldSettled").mockImplementation(() => {
			reached.resolve();
			return change.promise;
		});
		return {
			reached: reached.promise,
			release: () => change.resolve(),
			restore: () => spy.mockRestore(),
		};
	}

	/** A card whose image normalization a test can hold, to outlast the run it was sent from. */
	function imageCard(content: string) {
		return {
			customType: "ext-card",
			content: [
				{ type: "text" as const, text: content },
				{ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" },
			],
			display: false,
			attribution: "agent" as const,
		};
	}

	it("drops an aside when a new session abandons its run during the work-pool wait", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_BEFORE_NEW"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, runEvents } = harness;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// The new session clears the IRC queues and the transcript the aside belonged to.
			await session.newSession();
			yieldWait.release();
			await extensionTurn;
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_BEFORE_NEW")).toBe(false);
		// A transcript replacement abandons the old run without emitting an agent_end.
		expect(runEvents).toEqual([]);
		expect(session.isRunActive).toBe(false);
		await session.waitForRunEnd();
	});

	it("in an ACP session, one whose client prompt ends during the work-pool wait waits for the next client turn, and the paused run ends", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_AFTER_CLIENT_TURN"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			// The client prompt owns the session while the wake starts, and releases it in the wait.
			const clientTurn = session.prompt("CLIENT_PROMPT");
			await yieldWait.reached;
			await clientTurn;

			yieldWait.release();
			await setImmediate();
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		// The record waits for a prompt only the client can send, so the completed run's end is final.
		expect(runEvents).toEqual(["end"]);
		expect(session.isRunActive).toBe(false);

		await session.prompt("NEXT_CLIENT_PROMPT");
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_AFTER_CLIENT_TURN")).toBe(1);
	});

	it("in an ACP session, ends the run while aside normalization stays held for the next client turn", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		let asideSend: Promise<boolean> | undefined;
		const harness = await createHarness(async () => {
			if (asideSend) return;
			asideSend = harness.session.sendCustomMessage(imageCard("CARD_HELD_AFTER_CLIENT_LOOP"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await normalizeStarted.promise;
		});
		const { session, mock, runEvents } = harness;
		// Constant-true bridge models the deferral state the real ACP adapter reports once the
		// client's prompt has settled or been cancelled, or when no client prompt is open.
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		let agentStarts = 0;
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_start") agentStarts++;
		});
		try {
			await session.prompt("CLIENT_PROMPT");
			await settle(session);

			expect(session.hasAdmittedSubmission).toBe(true);
			expect(session.isStreaming).toBe(false);
			expect(session.isRunActive).toBe(false);
			expect(runEvents).toEqual(["end"]);
			expect(agentStarts).toBe(1);
			expect(mock.calls).toHaveLength(1);
			await session.waitForRunEnd();

			releaseNormalize.resolve();
			expect(await asideSend).toBe(false);
			await session.waitForAdmittedSubmissions();
			await settle(session);

			expect(session.hasAdmittedSubmission).toBe(false);
			expect(session.isRunActive).toBe(false);
			expect(runEvents).toEqual(["end"]);
			expect(agentStarts).toBe(1);
			expect(mock.calls).toHaveLength(1);
		} finally {
			releaseNormalize.resolve();
			await asideSend?.catch(() => {});
			normalizeSpy.mockRestore();
			unsubscribe();
		}

		await session.prompt("NEXT_CLIENT_PROMPT");
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_HELD_AFTER_CLIENT_LOOP")).toBe(1);
		expect(runEvents).toEqual(["end", "end"]);
	});

	it("keeps its run open while image normalization outlasts the loop", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			// The extension API returns void: the send is not awaited, and its normalization runs on.
			void harness.session.sendCustomMessage(imageCard("CARD_SLOW_IMAGE"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		try {
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);

			// The turn the aside asked for is still being prepared, so that run did not end the work.
			expect(mock.calls).toHaveLength(1);
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			releaseNormalize.resolve();
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_SLOW_IMAGE")).toBe(1);
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("folds when an Esc lands while its idle turn waits for the usage preflight", async () => {
		const { session, mock } = await createHarness();
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		const preflightReached = Promise.withResolvers<void>();
		const releasePreflight = Promise.withResolvers<void>();
		const preflightSpy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async () => {
				preflightReached.resolve();
				await releasePreflight.promise;
				return false;
			},
		);
		try {
			const sent = session.sendCustomMessage(card("CARD_IN_PREFLIGHT"), { deliverAs: "aside", triggerTurn: true });
			await preflightReached.promise;

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			releasePreflight.resolve();
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			releasePreflight.resolve();
			preflightSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(0);
		expect(persisted(session, "CARD_IN_PREFLIGHT")).toBe(true);
	});

	it("in plan mode, gets a turn when an Esc lands while startup-deferred extensions are still loading", async () => {
		const { session, mock, runEvents } = await createHarness();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const loadStarted = Promise.withResolvers<void>();
		const releaseLoad = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loadStarted.resolve();
			await releaseLoad.promise;
		});
		try {
			const sent = session.sendCustomMessage(card("CARD_BEFORE_LOAD_ESC"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await loadStarted.promise;

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			releaseLoad.resolve();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			releaseLoad.resolve();
		}

		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "CARD_BEFORE_LOAD_ESC")).toBe(1);
		expect(runEvents).toEqual(["end"]);
	});

	it("gets a turn when an idle Esc lands during that load with no plan mode", async () => {
		const { session, mock, runEvents } = await createHarness();
		const loadStarted = Promise.withResolvers<void>();
		const releaseLoad = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loadStarted.resolve();
			await releaseLoad.promise;
		});
		try {
			const sent = session.sendCustomMessage(card("CARD_BEFORE_IDLE_ESC"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await loadStarted.promise;

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			releaseLoad.resolve();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			releaseLoad.resolve();
		}

		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "CARD_BEFORE_IDLE_ESC")).toBe(1);
		expect(runEvents).toEqual(["end"]);
	});

	it("stays parked for a monitored wake when a rolled-back transition and a pooled contract catch its turn in the work-pool wait", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_POOLED"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		const switchPaused = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		session.setSessionBeforeSwitchReconciler(async () => {
			switchPaused.resolve();
			await releaseSwitch.promise;
		});
		const setSessionFileSpy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			throw new Error("forced switch failure");
		});
		let switched: Promise<boolean> | undefined;
		try {
			// The extension turn strands the aside, and its wake enters the work-pool wait.
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;

			// A pooled turn takes the worker, and a switch disconnects the agent before its own reset.
			void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			switched = session.switchSession(path.join(tempDir.path(), "target.jsonl"));
			await switchPaused.promise;

			yieldWait.release();
			await setImmediate();
			releaseSwitch.resolve();
			await expect(switched).rejects.toThrow("forced switch failure");
			await extensionTurn;
			await settle(session);
		} finally {
			yieldWait.release();
			releaseSwitch.resolve();
			yieldWait.restore();
			setSessionFileSpy.mockRestore();
			session.setSessionBeforeSwitchReconciler(null);
			await switched?.catch(() => {});
		}

		// The record waits for a wake of its own: a pooled turn must not flush it into its batch.
		expect(session.ircWakesPending).toBe(true);
		await session.prompt("POOLED_TURN");
		await settle(session);
		expect(requestsContaining(mock, "CARD_POOLED")).toBe(0);

		// Clearing the contract gives it that wake.
		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expect(requestsContaining(mock, "CARD_POOLED")).toBe(1);
	});

	it("gets its turn as soon as a rolled-back switch restores the queue it was parked in", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_ROLLED_BACK"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		const switchPaused = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		session.setSessionBeforeSwitchReconciler(async () => {
			switchPaused.resolve();
			await releaseSwitch.promise;
		});
		const setSessionFileSpy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			throw new Error("forced switch failure");
		});
		let switched: Promise<boolean> | undefined;
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;

			// The switch has disconnected the agent and has not yet snapshotted the queues.
			switched = session.switchSession(path.join(tempDir.path(), "target.jsonl"));
			await switchPaused.promise;

			yieldWait.release();
			await setImmediate();
			releaseSwitch.resolve();
			await expect(switched).rejects.toThrow("forced switch failure");
			await extensionTurn;
			await settle(session);
		} finally {
			yieldWait.release();
			releaseSwitch.resolve();
			yieldWait.restore();
			setSessionFileSpy.mockRestore();
			session.setSessionBeforeSwitchReconciler(null);
			await switched?.catch(() => {});
		}

		// The rollback restored the record into the live session: it gets its turn with no
		// further prompt from anyone.
		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_ROLLED_BACK")).toBe(1);
	});

	it("holds no run of the session that replaced its own open", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const { session, mock, runEvents } = await createHarness();
		try {
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			const sent = session.sendCustomMessage(imageCard("CARD_OLD_SESSION"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await normalizeStarted.promise;

			// The send belongs to the transcript this replaces.
			expect(await session.newSession()).toBe(true);
			await session.prompt("NEW_SESSION_TURN");
			await settle(session);

			// That turn ended the work of the new session: nothing of the old send follows it.
			expect(runEvents).toEqual(["end"]);
			expect(session.isRunActive).toBe(false);

			releaseNormalize.resolve();
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "CARD_OLD_SESSION")).toBe(0);
	});

	it("keeps the run of the session it lands in open when a new session starts during startup extension loading", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const { session, mock, runEvents } = await createHarness();
		const loadStarted = Promise.withResolvers<void>();
		const releaseLoad = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loadStarted.resolve();
			await releaseLoad.promise;
		});
		try {
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			const sent = session.sendCustomMessage(imageCard("CARD_AFTER_LOAD"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await loadStarted.promise;

			// The send is still waiting for the extensions when the new session commits; it goes on
			// into the new session once they load.
			expect(await session.newSession()).toBe(true);
			releaseLoad.resolve();
			await normalizeStarted.promise;
			await session.prompt("NEW_SESSION_TURN");
			await settle(session);

			// The aside's turn in this session is still being prepared, so that run did not end the work.
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			releaseNormalize.resolve();
			await sent;
			await settle(session);
		} finally {
			releaseLoad.resolve();
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_AFTER_LOAD")).toBe(1);
		expect(runEvents).toEqual(["pause", "end"]);
	});

	/** Strands a `triggerTurn` aside, then parks its wake as a deferred wake behind a pooled contract. */
	async function parkStrandedAsideBehindPool(target: AgentSession, yieldWait: HeldWorkPoolYieldWait): Promise<void> {
		const extensionTurn = target.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		await yieldWait.reached;
		void target.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
		yieldWait.release();
		await extensionTurn;
		await settle(target);
	}

	it("gives a parked aside its turn when an idle Esc lands before the pool clears, in a run of its own", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, runEvents } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(session.ircWakesPending).toBe(true);
			// Upstream assigns deferred wakes to a later run, so this run has already ended.
			expect(runEvents).toEqual(["end"]);
			expect(session.isRunActive).toBe(false);

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await session.setWorkPoolYieldItems([]);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_PARKED")).toBe(1);
		expect(runEvents).toEqual(["end", "end"]);
		expect(session.isRunActive).toBe(false);
	});

	it("folds every parked record in plan mode as the pool clears without starting another run", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_PLAN"), { deliverAs: "aside" });
		});
		const { session, mock, runEvents } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(runEvents).toEqual(["end"]);
			expect(session.isRunActive).toBe(false);

			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			await session.setWorkPoolYieldItems([]);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_PARKED_PLAN")).toBe(true);
		expect(runEvents).toEqual(["end"]);
		expect(session.isRunActive).toBe(false);
	});

	it("ends the replacement session's run while an aside of the session it replaced is still admitted", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_NEW"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, runEvents } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		// The image-bearing send belongs to the transcript the new session replaces, and stays
		// admitted across it: it promises the replacement nothing.
		const oldSend = session.sendCustomMessage(imageCard("CARD_OLD_SESSION"), {
			deliverAs: "aside",
			triggerTurn: true,
		});
		try {
			await normalizeStarted.promise;
			expect(await session.newSession()).toBe(true);

			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(runEvents).toEqual(["end"]);
			expect(session.isRunActive).toBe(false);
			await session.waitForRunEnd();
			expect(session.hasAdmittedSubmission).toBe(true);

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await session.setWorkPoolYieldItems([]);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		// The full admission drain still tracks the old work, which drops its record on completion.
		expect(await oldSend).toBe(false);
		await session.waitForAdmittedSubmissions();
		await settle(session);
		expect(session.hasAdmittedSubmission).toBe(false);
		expect(requestsContaining(mock, "CARD_OLD_SESSION")).toBe(0);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain("CARD_OLD_SESSION");

		// The parked aside's own turn runs in a run of its own, which ends as the replacement session's first did.
		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_PARKED_NEW")).toBe(1);
		expect(runEvents).toEqual(["end", "end"]);
		expect(session.isRunActive).toBe(false);
	});

	it("ends its run when an Esc in the usage preflight folds the aside the run waited for", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const preflightReached = Promise.withResolvers<void>();
		const releasePreflight = Promise.withResolvers<void>();
		// Held only for the aside's own turn: the extension turn below runs the same preflight.
		let holdPreflight = false;
		const preflightSpy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async () => {
				if (!holdPreflight) return false;
				preflightReached.resolve();
				await releasePreflight.promise;
				return false;
			},
		);
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			// The extension API returns void: the send outlives the run it was made from.
			void harness.session.sendCustomMessage(imageCard("CARD_IN_PREFLIGHT_ESC"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// The aside leaves normalization and reaches the preflight of the turn it was promised.
			holdPreflight = true;
			releaseNormalize.resolve();
			await preflightReached.promise;
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			releasePreflight.resolve();
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			releasePreflight.resolve();
			normalizeSpy.mockRestore();
			preflightSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(session.agent.state.messages)).toContain("CARD_IN_PREFLIGHT_ESC");
		expect(runEvents).toEqual(["end"]);
		expect(session.isRunActive).toBe(false);
	});

	interface HeldSessionTransition {
		/** Settles once a transition has disconnected the agent and not yet bumped the generation. */
		reached: Promise<void>;
		release(): void;
		restore(): void;
	}

	/** Holds the next session transition in `SessionManager.flush()`, which `newSession()` awaits
	 *  after `#disconnectFromAgent()` and before it bumps `#sessionGeneration`. */
	function holdSessionTransition(target: AgentSession): HeldSessionTransition {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const spy = spyOn(target.sessionManager, "flush").mockImplementation(async () => {
			if (!held) return;
			held = false;
			reached.resolve();
			await release.promise;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	interface HeldIdleCompaction {
		/** Settles once a wake has parked on the held idle compaction. */
		reached: Promise<void>;
		/** Lets the next `waitForContextReplacement()` caller park; earlier callers see no compaction. */
		arm(): void;
		release(): void;
		restore(): void;
	}

	/** Holds the first armed `waitForContextReplacement()` call, the window a wake parks in while an
	 *  automatic idle compaction runs. Unarmed and after the hold it answers "none running", as the
	 *  real one does, so only the caller under test parks. */
	function holdIdleCompaction(): HeldIdleCompaction {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let armed = false;
		let held = false;
		const spy = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() => {
			if (!armed || held) return undefined;
			held = true;
			reached.resolve();
			return release.promise;
		});
		return {
			reached: reached.promise,
			arm: () => {
				armed = true;
			},
			release: () => release.resolve(),
			restore: () => spy.mockRestore(),
		};
	}

	it("in plan mode, one whose normalization outlasts the start of a new session runs no turn in the replacement transcript", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const { session, mock } = await createHarness();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		// Holds the new session after it has disconnected the agent and before it bumps the session
		// generation: the window in which a bare generation check still reads "same session".
		const transition = holdSessionTransition(session);
		try {
			// `triggerTurn` keeps plan mode from folding it, so only the transition can stop the turn.
			const sent = session.sendCustomMessage(imageCard("CARD_MID_TRANSITION"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await normalizeStarted.promise;
			const started = session.newSession();
			await transition.reached;

			releaseNormalize.resolve();
			await setImmediate();
			transition.release();
			expect(await started).toBe(true);
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			transition.release();
			transition.restore();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(0);
		expect(persisted(session, "CARD_MID_TRANSITION")).toBe(false);
	});

	it("abandons its run when a new session drops the aside its admission held open", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			// The extension API returns void: the send outlives the run it was made from.
			void harness.session.sendCustomMessage(imageCard("CARD_DROPPED_BY_NEW"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);
			// The loop stopped, but the admitted aside still promises this run another turn.
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// The new session owns the transcript now, so the send lands nowhere: no record is
			// queued, folded or prompted, and only its admission closes.
			expect(await session.newSession()).toBe(true);
			releaseNormalize.resolve();
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_DROPPED_BY_NEW")).toBe(false);
		expect(runEvents).toEqual([]);
		expect(session.isRunActive).toBe(false);
		await session.waitForRunEnd();
	});

	it("abandons its run when a new session commits after its wake re-queued the records", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_REQUEUED_BY_NEW"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		const yieldWait = holdWorkPoolYieldWait(session);
		const transition = holdSessionTransition(session);
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// The wake leaves its yield wait while the new session has disconnected the agent and
			// has not yet bumped the generation, so it re-queues its records for the transition.
			const started = session.newSession();
			await transition.reached;
			yieldWait.release();
			await setImmediate();
			transition.release();
			expect(await started).toBe(true);
			await extensionTurn;
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
			transition.release();
			transition.restore();
		}

		// The committed transcript replacement abandoned the run and cleared its queued record.
		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_REQUEUED_BY_NEW")).toBe(false);
		expect(runEvents).toEqual([]);
		expect(session.isRunActive).toBe(false);
		await session.waitForRunEnd();
	});

	it("abandons its run when a new session commits while its wake waits out an idle compaction", async () => {
		const compaction = holdIdleCompaction();
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_BEFORE_COMPACTION"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			// From here the only waitForContextReplacement() call left in this settle is the wake's.
			compaction.arm();
		});
		const { session, mock, runEvents } = harness;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await compaction.reached;
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// The wake is in upstream's idle-delivery window waiting for compaction; replacing
			// the transcript clears its queued records and cancels the window.
			expect(await session.newSession()).toBe(true);
			compaction.release();
			await setImmediate();
			await settle(session);
		} finally {
			compaction.release();
			compaction.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_BEFORE_COMPACTION")).toBe(false);
		expect(runEvents).toEqual([]);
		expect(session.isRunActive).toBe(false);
		await session.waitForRunEnd();
	});

	it("discards the future-run parked record when a new session starts", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_POOL"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, runEvents } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(session.ircWakesPending).toBe(true);
			expect(runEvents).toEqual(["end"]);
			expect(session.isRunActive).toBe(false);

			// The record waits for the pool to clear; the new session discards it instead.
			expect(await session.newSession()).toBe(true);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_PARKED_POOL")).toBe(false);
		expect(runEvents).toEqual(["end"]);
		expect(session.isRunActive).toBe(false);
	});

	it("discards the future-run parked record when a session switch commits", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_SWITCH"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(runEvents).toEqual(["end"]);
			expect(session.isRunActive).toBe(false);

			expect(await session.switchSession(path.join(tempDir.path(), "switch-target.jsonl"))).toBe(true);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(runEvents).toEqual(["end"]);
		expect(session.isRunActive).toBe(false);
	});

	it("discards the future-run parked record when the context resets", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_RESET"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, runEvents } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(runEvents).toEqual(["end"]);
			expect(session.isRunActive).toBe(false);

			// A context reset bumps the session generation like /new, so the parked record belongs
			// to a transcript that no longer exists and no turn of this run's can follow.
			expect(await session.resetSessionContext()).toBeDefined();
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(runEvents).toEqual(["end"]);
		expect(session.isRunActive).toBe(false);
		// The reset discarded the record itself, not just the run it would have started.
		expect(session.ircWakesPending).toBe(false);
	});

	it("hands its record to a transition that starts while the generation check awaits", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const { session, mock } = await createHarness();
		// `triggerTurn` in plan mode: only the transition can stop this turn.
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		let callsWhenTransitionStarted = Number.POSITIVE_INFINITY;
		try {
			const sent = session.sendCustomMessage(imageCard("CARD_IN_GENERATION_AWAIT"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await normalizeStarted.promise;
			// Starts `/new` three microtasks after normalization resolves, which lands it after the
			// dispatch has read `isSessionTransitioning` and before its generation await resumes —
			// the window a check made before that await cannot see. The hop count pins that
			// alignment; the assertion below holds whichever way the two interleave.
			let chain: Promise<unknown> = releaseNormalize.promise;
			for (let hop = 0; hop < 3; hop++) chain = chain.then(() => undefined);
			void chain.then(() => {
				callsWhenTransitionStarted = mock.calls.length;
				void session.newSession();
			});
			releaseNormalize.resolve();
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		// No request carrying the record was made once the transition had started: a turn after
		// that point would have run against the transcript replacing the one it was sent to.
		const leaked = mock.calls.findIndex(
			(call, index) =>
				index >= callsWhenTransitionStarted &&
				JSON.stringify(call.context.messages).includes("CARD_IN_GENERATION_AWAIT"),
		);
		expect(leaked).toBe(-1);
	});

	it("does not hold a session transition open while it queues an aside the transition's own hook sent", async () => {
		const { session, mock } = await createHarness();
		// The reconciler runs inside switchSession()'s transition scope, which awaits it. A send
		// that waited the transition out instead of queueing would never return here, and the
		// switch would never finish: this test hangs to its timeout rather than failing an assert.
		let hookResult: boolean | undefined;
		session.setSessionSwitchReconciler(async () => {
			hookResult = await session.sendCustomMessage(card("CARD_FROM_HOOK"), { deliverAs: "aside" });
		});
		expect(await session.switchSession(path.join(tempDir.path(), "hook-target.jsonl"))).toBe(true);
		// The send returns without starting a turn inside the transition scope, and the record it
		// queued reaches the new session's first turn instead of being lost.
		expect(hookResult).toBe(false);
		await settle(session);
		expect(requestsContaining(mock, "CARD_FROM_HOOK")).toBe(1);
	});

	it("gets its turn when a rolled-back switch restores the record its cancelled preflight parked", async () => {
		const { session, mock } = await createHarness();
		// Plan mode proves the parked record still carries its turn request: an aside without one
		// folds into context here.
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const preflightReached = Promise.withResolvers<void>();
		const releasePreflight = Promise.withResolvers<void>();
		let holdPreflight = true;
		const preflightSpy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async () => {
				if (!holdPreflight) return false;
				holdPreflight = false;
				preflightReached.resolve();
				await releasePreflight.promise;
				return false;
			},
		);
		const switchPaused = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		session.setSessionBeforeSwitchReconciler(async () => {
			switchPaused.resolve();
			await releaseSwitch.promise;
		});
		const setSessionFileSpy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			throw new Error("forced switch failure");
		});
		let switched: Promise<boolean> | undefined;
		const sent = session.sendCustomMessage(card("CARD_IN_PREFLIGHT_SWITCH"), {
			deliverAs: "aside",
			triggerTurn: true,
		});
		try {
			await preflightReached.promise;
			// The switch disconnects the agent and its internal abort cancels the preflight; it
			// then pauses before it snapshots the IRC queues and bumps the generation.
			switched = session.switchSession(path.join(tempDir.path(), "target.jsonl"));
			await switchPaused.promise;
			releasePreflight.resolve();
			expect(await sent).toBe(false);

			releaseSwitch.resolve();
			await expect(switched).rejects.toThrow("forced switch failure");
			await settle(session);
		} finally {
			releasePreflight.resolve();
			releaseSwitch.resolve();
			preflightSpy.mockRestore();
			setSessionFileSpy.mockRestore();
			session.setSessionBeforeSwitchReconciler(null);
			await switched?.catch(() => {});
			await sent.catch(() => {});
		}

		// The rollback restored the record into the live session: it gets the turn it was
		// promised, with no further prompt from anyone.
		expect(mock.calls).toHaveLength(1);
		expect(requestsContaining(mock, "CARD_IN_PREFLIGHT_SWITCH")).toBe(1);
	});

	interface HeldAbortCleanup {
		/** Settles once an abort has begun and not yet released its run-check barrier. */
		reached: Promise<void>;
		release(): void;
		restore(): void;
	}

	/** Holds the first abort in `SessionMaintenance.abortCompaction()`, which `abort()` awaits
	 *  before it releases its run-check barrier. That window is where a background send reaches
	 *  the session while the interrupt is in flight. */
	function holdAbortCleanup(): HeldAbortCleanup {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const spy = spyOn(SessionMaintenance.prototype, "abortCompaction").mockImplementation(() => {
			if (!held) return undefined;
			held = false;
			reached.resolve();
			return release.promise;
		});
		return { reached: reached.promise, release: () => release.resolve(), restore: () => spy.mockRestore() };
	}

	it("keeps the run an Esc stopped open for one sent while that abort unwinds", async () => {
		const { session, mock, runEvents } = await createHarness();
		const streamReached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		mock.push(async () => {
			streamReached.resolve();
			await releaseStream.promise;
			return { content: ["Interrupted."] };
		});
		const abortCleanup = holdAbortCleanup();
		let aborted: Promise<void> | undefined;
		try {
			const run = session.prompt("LIVE_RUN");
			await streamReached.promise;
			aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			releaseStream.resolve();
			await abortCleanup.reached;

			// Queued behind the run the Esc is stopping: the post-abort drain owes it a turn.
			expect(
				await session.sendCustomMessage(card("CARD_DURING_ABORT"), { deliverAs: "aside", triggerTurn: true }),
			).toBe(false);
			abortCleanup.release();
			await aborted;
			await run;
			await settle(session);
		} finally {
			releaseStream.resolve();
			abortCleanup.release();
			abortCleanup.restore();
			await aborted?.catch(() => {});
		}

		// The interrupted loop pauses for the new aside, whose turn closes the run.
		expect(requestsContaining(mock, "CARD_DURING_ABORT")).toBe(1);
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("tells extensions that the run an Esc stopped has ended before the turn of an aside that waited in it starts", async () => {
		const told: string[] = [];
		const { session, mock, runEvents } = await createHarness(undefined, undefined, pi => {
			pi.on("agent_start", () => {
				told.push("start");
			});
			pi.on("agent_end", event => {
				told.push(event.willContinue ? "end, goes on" : "end");
			});
		});
		const streamReached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		mock.push(async () => {
			streamReached.resolve();
			await releaseStream.promise;
			return { content: ["Interrupted."] };
		});
		const run = session.prompt("LIVE_RUN");
		await streamReached.promise;
		await session.sendCustomMessage(card("CARD_IN_RUN"), { deliverAs: "aside", triggerTurn: true });
		expect(session.hasPendingMessages).toBe(true);

		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		releaseStream.resolve();
		await aborted;
		await run;
		await setImmediate();

		// The card waits out the idle delivery window: no turn runs, and one is owed.
		expect(session.isStreaming).toBe(false);
		expect(told).toEqual(["start", "end"]);
		expect(session.hasPendingMessages).toBe(true);
		expect(session.queuedMessageCount).toBe(0);

		await settle(session);
		expect(told).toEqual(["start", "end", "start", "end"]);
		expect(session.hasPendingMessages).toBe(false);
		expect(requestsContaining(mock, "CARD_IN_RUN")).toBe(1);
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("tells extensions nothing of an older turn that settles after an Esc ended the newer one", async () => {
		const told: string[] = [];
		const { session, mock } = await createHarness(undefined, undefined, pi => {
			pi.on("agent_end", event => {
				told.push(event.willContinue ? "goes on" : "end");
			});
		});
		const settling = Promise.withResolvers<void>();
		const releaseSettling = Promise.withResolvers<void>();
		const settlingSpy = spyOn(TurnRecovery.prototype, "handleEmptyAssistantStop").mockImplementationOnce(async () => {
			settling.resolve();
			await releaseSettling.promise;
			return undefined;
		});
		const newerStreams = Promise.withResolvers<void>();
		const releaseNewer = Promise.withResolvers<void>();
		mock.push({ content: ["The older turn."] });
		mock.push(async () => {
			newerStreams.resolve();
			await releaseNewer.promise;
			return { content: ["Interrupted."] };
		});
		try {
			const older = session.prompt("OLDER_TURN");
			await settling.promise;
			const newer = session.agent.prompt({ role: "user", content: "NEWER_TURN", timestamp: Date.now() });
			await newerStreams.promise;
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			releaseNewer.resolve();
			await newer;
			while (told.length === 0) await setImmediate();
			releaseSettling.resolve();
			await aborted;
			await older;
			await settle(session);
		} finally {
			releaseSettling.resolve();
			settlingSpy.mockRestore();
		}
		expect(told).toEqual(["end"]);
	});

	it("has nothing pending at the end of a run an Esc stopped when what waited in it gets no turn", async () => {
		const ends: Array<{ goesOn: boolean; pending: boolean }> = [];
		const live: { session?: AgentSession } = {};
		const { session, mock } = await createHarness(undefined, undefined, pi => {
			pi.on("agent_end", event => {
				ends.push({ goesOn: event.willContinue === true, pending: live.session?.hasPendingMessages === true });
			});
		});
		live.session = session;
		const streamReached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		mock.push(async () => {
			streamReached.resolve();
			await releaseStream.promise;
			return { content: ["Interrupted."] };
		});
		const run = session.prompt("LIVE_RUN");
		await streamReached.promise;
		await session.sendCustomMessage(card("PASSIVE_IN_RUN"), { deliverAs: "aside" });

		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		releaseStream.resolve();
		await aborted;
		await run;
		await settle(session);

		expect(ends).toEqual([{ goesOn: false, pending: false }]);
		expect(session.hasPendingMessages).toBe(false);
		expect(session.isRunActive).toBe(false);
		expect(persisted(session, "PASSIVE_IN_RUN")).toBe(true);
		expect(mock.calls).toHaveLength(1);
	});

	it("counts a peer's message to an idle session as pending until its turn has it, and never as queued input", async () => {
		const { session, mock } = await createHarness(undefined, undefined, () => {});
		const extensionErrors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: (_action, error) => extensionErrors.push(error),
			reportRuntimeError: error => extensionErrors.push(error),
		});
		expect(extensionErrors).toEqual([]);
		const extension = session.extensionRunner!.createContext();
		const waits = () => ({ pending: extension.hasPendingMessages(), queued: extension.hasQueuedMessages() });
		const streamReached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		mock.push(async () => {
			streamReached.resolve();
			await releaseStream.promise;
			return { content: ["Woken."] };
		});

		await session.deliverIrcMessage({
			id: "peer-at-idle",
			from: "Peer",
			to: "Main",
			body: "AT_IDLE",
			ts: Date.now(),
		});
		expect(session.isStreaming).toBe(false);
		expect(waits()).toEqual({ pending: true, queued: false });

		await streamReached.promise;
		expect(session.isStreaming).toBe(true);
		expect(waits()).toEqual({ pending: false, queued: false });
		await session.followUp("QUEUED_INPUT");
		expect(waits()).toEqual({ pending: true, queued: true });
		releaseStream.resolve();
		await settle(session);
		expect(waits()).toEqual({ pending: false, queued: false });
		expect(JSON.stringify(mock.calls.at(-1)!.context.messages).split("AT_IDLE")).toHaveLength(2);
	});

	it("keeps an interrupted run open for an ordinary peer queued while drains are paused", async () => {
		const { session, mock, runEvents } = await createHarness();
		const streamReached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		mock.push(async () => {
			streamReached.resolve();
			await releaseStream.promise;
			return { content: ["Interrupted."] };
		});
		let run: Promise<unknown> | undefined;
		let aborted: Promise<void> | undefined;
		try {
			await session.withQueueDrainPaused(async () => {
				run = session.prompt("LIVE_RUN");
				await streamReached.promise;
				aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
				// The peer arrives after suppression latches, before the aborted loop can stop.
				expect(
					await session.deliverIrcMessage({
						id: "peer-during-abort",
						from: "Peer",
						to: "Main",
						body: "PEER_DURING_ABORT",
						ts: Date.now(),
					}),
				).toBe("injected");
				releaseStream.resolve();
				await aborted;
				await run;
				await session.waitForIdle();
				await setImmediate();

				expect(session.getLastAssistantMessage()?.stopReason).toBe("aborted");
				expect(mock.calls).toHaveLength(1);
				expect(session.wakeSources).toEqual({ jobs: [], agents: [], queued: true });
				expect(session.isRunActive).toBe(true);
				expect(runEvents).toEqual(["pause"]);
			});
			await settle(session);
			await session.waitForRunEnd();
		} finally {
			releaseStream.resolve();
			await aborted?.catch(() => {});
			await run?.catch(() => {});
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "PEER_DURING_ABORT")).toBe(1);
		expect(runEvents).toEqual(["pause", "end"]);
		expect(session.isRunActive).toBe(false);
	});

	it("keeps a run inside a mode-exit teardown open for the aside that teardown parks", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_AT_MODE_EXIT"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;

		// Leaving a mode (Vibe, plan) runs its teardown with both drains suppressed. The turn below
		// ends inside that window, so the aside stranded after its last poll is parked, not dropped:
		// the teardown resumes it as soon as the suppression lifts.
		await session.withQueueDrainPaused(async () => {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			expect(runEvents).not.toContain("end");
			expect(session.isRunActive).toBe(true);
		});
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_AT_MODE_EXIT")).toBe(1);
		// The run cannot end until the teardown releases the parked turn and it finishes.
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("gets its turn when a rolled-back switch restores the record that was already queued behind the run", async () => {
		const { session, mock } = await createHarness();
		// Plan mode proves the restored record still carries its turn request: an aside without one
		// folds into context here instead of waking.
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const streamReached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		mock.push(async () => {
			streamReached.resolve();
			await releaseStream.promise;
			return { content: ["Interrupted."] };
		});
		const setSessionFileSpy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			throw new Error("forced switch failure");
		});
		let switched: Promise<boolean> | undefined;
		let run: Promise<unknown> | undefined;
		try {
			run = session.prompt("LIVE_RUN");
			await streamReached.promise;
			// Queued behind the live run. The switch's internal abort below skips the loop's final
			// aside poll, so the record is still in the bridge when the switch snapshots it.
			expect(
				await session.sendCustomMessage(card("CARD_QUEUED_BEHIND_RUN"), {
					deliverAs: "aside",
					triggerTurn: true,
				}),
			).toBe(false);
			switched = session.switchSession(path.join(tempDir.path(), "target.jsonl"));
			releaseStream.resolve();
			await expect(switched).rejects.toThrow("forced switch failure");
			await run.catch(() => {});
			await settle(session);
		} finally {
			releaseStream.resolve();
			setSessionFileSpy.mockRestore();
			await switched?.catch(() => {});
			await run?.catch(() => {});
		}

		// The rollback put the record back into the live session, so the turn it was promised runs
		// there; without the resume it would only ride the next unrelated prompt as context.
		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_QUEUED_BEHIND_RUN")).toBe(1);
	});

	it("is not ended by a second send's failure while a live wake still holds its records", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_IN_WAKE"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, runEvents } = harness;
		// Hold the stranded aside's turn at the work-pool yield join: its record has left every IRC
		// queue and lives only inside the wake, where nothing else can see that it still owes a turn.
		const turnWaiting = Promise.withResolvers<void>();
		const yieldChange = Promise.withResolvers<void>();
		const yieldSpy = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			turnWaiting.resolve();
			return yieldChange.promise;
		});
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			throw new Error("image normalization failed");
		});
		let extensionTurn: Promise<boolean> | undefined;
		try {
			extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await turnWaiting.promise;

			// A second `triggerTurn` aside that never reaches a queue. Cancelling its own promise is
			// right; deciding the first record's, which is still on its way to a turn, is not.
			await expect(
				session.sendCustomMessage(
					{
						customType: "ext-card",
						content: [
							{ type: "text", text: "CARD_THAT_FAILS" },
							{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
						],
						display: false,
						attribution: "agent",
					},
					{ deliverAs: "aside", triggerTurn: true },
				),
			).rejects.toThrow("image normalization failed");
			expect(runEvents).not.toContain("end");
			expect(session.isRunActive).toBe(true);

			yieldChange.resolve();
			await extensionTurn;
			await settle(session);
		} finally {
			yieldChange.resolve();
			normalizeSpy.mockRestore();
			yieldSpy.mockRestore();
			await extensionTurn?.catch(() => {});
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_IN_WAKE")).toBe(1);
		// Exactly one end: the failed send must not close a run that still owes the wake a turn.
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("abandons the run when disposal cancels the turn a mode exit had parked", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_AT_DISPOSE"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;

		// Disposal abandons the run and saves its queued context; it emits no agent_end.
		await session.withQueueDrainPaused(async () => {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			expect(runEvents).not.toContain("end");
			expect(session.isRunActive).toBe(true);
			session.beginDispose();
		});
		await settle(session);

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_AT_DISPOSE")).toBe(true);
		expect(runEvents.filter(event => event === "end")).toEqual([]);
		expect(session.isRunActive).toBe(false);
		await session.waitForRunEnd();
	});

	it("is not ended by a send that fails while the turn its records went to is still running", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_IN_RUNNING_WAKE"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		// The extension turn answers at once; the wake turn its stranded aside starts is held
		// mid-stream, which is past the point where the wake gave its records to that turn.
		const wakeStreamReached = Promise.withResolvers<void>();
		const releaseWakeStream = Promise.withResolvers<void>();
		mock.push(async () => ({ content: ["Acknowledged."] }));
		mock.push(async () => {
			wakeStreamReached.resolve();
			await releaseWakeStream.promise;
			return { content: ["Woken."] };
		});
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			throw new Error("image normalization failed");
		});
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await wakeStreamReached.promise;

			await expect(
				session.sendCustomMessage(
					{
						customType: "ext-card",
						content: [
							{ type: "text", text: "CARD_THAT_FAILS" },
							{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
						],
						display: false,
						attribution: "agent",
					},
					{ deliverAs: "aside", triggerTurn: true },
				),
			).rejects.toThrow("image normalization failed");
			// The turn the first record was handed to is still streaming: nothing has ended the run.
			expect(runEvents).toEqual(["pause"]);
			expect(session.isRunActive).toBe(true);

			releaseWakeStream.resolve();
			await settle(session);
		} finally {
			releaseWakeStream.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_IN_RUNNING_WAKE")).toBe(1);
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("is not ended by a resume that runs while the turn the send itself started is streaming", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const asideStreamReached = Promise.withResolvers<void>();
		const releaseAsideStream = Promise.withResolvers<void>();
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			// The extension API returns void: the send is not awaited, and its normalization runs on.
			void harness.session.sendCustomMessage(imageCard("CARD_SLOW_IMAGE"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		mock.push(async () => ({ content: ["Acknowledged."] }));
		mock.push(async () => {
			asideStreamReached.resolve();
			await releaseAsideStream.promise;
			return { content: ["Answered."] };
		});
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// The aside's own turn starts and is held mid-stream. Its record is in no queue now: it
			// belongs to that turn, which is the continuation the end above was left open for.
			releaseNormalize.resolve();
			await asideStreamReached.promise;

			// Plan mode makes the aside below fold rather than wake, so the resume its send triggers
			// finds nothing queued that owes a turn — and must still not end the run.
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			expect(await session.sendCustomMessage(card("PLAIN_ASIDE"), { deliverAs: "aside" })).toBe(false);
			expect(runEvents).toEqual(["pause"]);
			expect(session.isRunActive).toBe(true);

			releaseAsideStream.resolve();
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			releaseAsideStream.resolve();
			normalizeSpy.mockRestore();
		}

		// The aside got the turn it asked for (the plain one rode that turn as a step-boundary
		// aside), and that turn's end is the only one that closed the run.
		expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("CARD_SLOW_IMAGE");
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("keeps the run open across the park a cancelled preflight makes on a running transition", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const preflightReached = Promise.withResolvers<void>();
		const releasePreflight = Promise.withResolvers<void>();
		let holdPreflight = false;
		const preflightSpy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async () => {
				if (!holdPreflight) return false;
				holdPreflight = false;
				preflightReached.resolve();
				await releasePreflight.promise;
				return false;
			},
		);
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			// The extension API returns void: the send is not awaited, and its normalization runs on.
			void harness.session.sendCustomMessage(imageCard("CARD_PARKED_BY_SWITCH"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		// Plan mode proves the parked record still carries its turn request: an aside without one
		// folds into context here instead of waking.
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const switchPaused = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		session.setSessionBeforeSwitchReconciler(async () => {
			switchPaused.resolve();
			await releaseSwitch.promise;
		});
		const setSessionFileSpy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			throw new Error("forced switch failure");
		});
		let switched: Promise<boolean> | undefined;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);
			// That run's end is held open for the turn the still-normalizing aside asked for.
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// Released at idle, the aside goes to its own prompt, whose preflight is held.
			holdPreflight = true;
			releaseNormalize.resolve();
			await preflightReached.promise;

			// The switch disconnects the agent and its internal abort cancels that preflight; it
			// then pauses before it snapshots the IRC queues and bumps the generation.
			switched = session.switchSession(path.join(tempDir.path(), "target.jsonl"));
			await switchPaused.promise;
			releasePreflight.resolve();
			await setImmediate();
			// The record is parked with the transition, which still owes it a turn, so the run must
			// not have been declared over in the gap between the cancelled prompt and that park.
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			releaseSwitch.resolve();
			await expect(switched).rejects.toThrow("forced switch failure");
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			releasePreflight.resolve();
			releaseSwitch.resolve();
			normalizeSpy.mockRestore();
			preflightSpy.mockRestore();
			setSessionFileSpy.mockRestore();
			session.setSessionBeforeSwitchReconciler(null);
			await switched?.catch(() => {});
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_PARKED_BY_SWITCH")).toBe(1);
		expect(runEvents).toEqual(["pause", "end"]);
	});

	/** Where the aside's own wake turn is held: mid-stream, or in the preparation the claimed turn
	 *  runs before its model call. A held preparation ends only when an abort cancels it. */
	type OwnTurnHold = "stream" | "preparation";

	/**
	 * Strands a `triggerTurn` aside after the extension turn's last aside poll and runs until the
	 * aside's own wake turn is held at `hold`. With `escInWait`, an Esc lands first while that wake
	 * waits for the work-pool yield change, before its turn starts.
	 *
	 * The extension turn spends a goal's whole token budget. A budget-limited goal keeps its
	 * accounting through an Esc, so the maintenance of every later `agent_end` awaits the goal
	 * ledger, as a session with a goal does.
	 */
	async function holdOwnAsideTurn(
		hold: OwnTurnHold,
		escInWait: boolean,
	): Promise<{ harness: Harness; releaseStream(): void }> {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_OWN_TURN"), { deliverAs: "aside", triggerTurn: true });
		}, [{ content: ["Acknowledged."], usage: { input: 10, output: 5 } }]);
		const { session, mock } = harness;
		await session.goalRuntime.createGoal({ objective: "Ship it", tokenBudget: 1 });
		const reached = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		if (hold === "stream") {
			mock.push(async () => {
				reached.resolve();
				await releaseStream.promise;
				return { content: ["Woken."] };
			});
		} else {
			let preparations = 0;
			session.agent.addBeforeModelCallHook(async signal => {
				// The extension turn's model call passes; the aside's own turn makes the second.
				if (++preparations !== 2) return;
				reached.resolve();
				if (signal && !signal.aborted) {
					const aborted = Promise.withResolvers<void>();
					signal.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
				}
				signal?.throwIfAborted();
			});
		}
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;
			if (escInWait) await session.abort({ reason: USER_INTERRUPT_LABEL });
			yieldWait.release();
			await extensionTurn;
			await reached.promise;
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}
		expect(session.getGoalModeState()?.goal.status).toBe("budget-limited");
		return { harness, releaseStream: () => releaseStream.resolve() };
	}

	it("ends its run once when an Esc stops the turn it got after an Esc in its wait", async () => {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", true);
		const { session, mock, runEvents } = harness;
		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		releaseStream();
		await aborted;
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_OWN_TURN")).toBe(1);
		// The run paused for the aside's turn, and the stopped turn's own loop end ends it, once.
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("ends its run once when an Esc stops that turn in its preparation before the model call", async () => {
		const { harness } = await holdOwnAsideTurn("preparation", true);
		const { session, mock, runEvents } = harness;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await settle(session);

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(session.agent.state.messages)).toContain("CARD_OWN_TURN");
		expect(runEvents).toEqual(["pause", "end"]);
	});

	it("ends its run once when an Esc stops its turn with no earlier interrupt", async () => {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", false);
		const { session, mock, runEvents } = harness;
		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		releaseStream();
		await aborted;
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_OWN_TURN")).toBe(1);
		expect(runEvents).toEqual(["pause", "end"]);
	});

	/** Queues a second `triggerTurn` aside behind the aside's own held turn, then an Esc stops that turn. */
	async function stopOwnTurnWithSuccessorQueued(escInWait: boolean): Promise<Harness> {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", escInWait);
		const { session } = harness;
		expect(await session.sendCustomMessage(card("CARD_SUCCESSOR"), { deliverAs: "aside", triggerTurn: true })).toBe(
			false,
		);
		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		releaseStream();
		await aborted;
		await settle(session);
		return harness;
	}

	it("keeps a stopped turn's run open for a triggerTurn aside queued while it ran, after an Esc in its wait", async () => {
		const { mock, runEvents } = await stopOwnTurnWithSuccessorQueued(true);

		expect(mock.calls).toHaveLength(3);
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("CARD_SUCCESSOR");
		// The stopped turn's loop ends while the queued aside still owes its turn: the run pauses
		// for it, and only that turn's end ends the run.
		expect(runEvents).toEqual(["pause", "pause", "end"]);
	});

	it("keeps a stopped turn's run open for a triggerTurn aside queued while it ran", async () => {
		const { mock, runEvents } = await stopOwnTurnWithSuccessorQueued(false);

		expect(mock.calls).toHaveLength(3);
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("CARD_SUCCESSOR");
		expect(runEvents).toEqual(["pause", "pause", "end"]);
	});

	it("abandons a disposed session's run although a steer stays queued", async () => {
		const { session, mock, runEvents } = await createHarness(undefined, [
			{ content: ["Acknowledged."], usage: { input: 10, output: 5 } },
		]);
		// The first turn spends the goal's budget, as in holdOwnAsideTurn.
		await session.goalRuntime.createGoal({ objective: "Ship it", tokenBudget: 1 });
		await session.prompt("FIRST_TURN");
		expect(session.getGoalModeState()?.goal.status).toBe("budget-limited");
		const wakeStreamReached = Promise.withResolvers<void>();
		const releaseWakeStream = Promise.withResolvers<void>();
		mock.push(async () => {
			wakeStreamReached.resolve();
			await releaseWakeStream.promise;
			return { content: ["Woken."] };
		});
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			expect(
				await session.deliverIrcMessage({
					id: "dispose-note",
					from: "DisposePeer",
					to: "DisposeRecipient",
					body: "WAKE_NOTE",
					ts: Date.now(),
				}),
			).toBe("woken");
			await yieldWait.reached;
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			yieldWait.release();
			await wakeStreamReached.promise;
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}
		expect(await session.sendCustomMessage(card("QUEUED_STEER"))).toBe(false);
		session.beginDispose();
		const aborted = session.abort();
		releaseWakeStream.resolve();
		await aborted;
		await session.dispose();

		// No turn takes the steer once the session is disposed, and disposal abandons the stopped wake's run with no
		// end: the first run's end is the last.
		expect(mock.calls).toHaveLength(2);
		expect(runEvents).toEqual(["end"]);
		expect(session.isRunActive).toBe(false);
	});

	/** Disposes the session while the aside's own wake turn, started after an Esc in its wait, holds its records mid-stream. */
	async function disposeDuringOwnTurn(queueSteer: boolean): Promise<Harness> {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", true);
		const { session, runEvents } = harness;
		if (queueSteer) expect(await session.sendCustomMessage(card("QUEUED_STEER"))).toBe(false);
		session.beginDispose();
		// Disposal abandons the run that turn paused, with no end, while the turn still holds its records.
		expect(runEvents).toEqual(["pause"]);
		expect(session.isRunActive).toBe(false);
		const aborted = session.abort();
		releaseStream();
		await aborted;
		await session.dispose();
		return harness;
	}

	it("abandons the run the aside's own turn paused when disposal stops that turn", async () => {
		const { mock, runEvents } = await disposeDuringOwnTurn(false);

		expect(mock.calls).toHaveLength(2);
		expect(runEvents).toEqual(["pause"]);
	});

	it("abandons the run the aside's own turn paused when disposal stops it with a steer queued", async () => {
		const { mock, runEvents } = await disposeDuringOwnTurn(true);

		expect(mock.calls).toHaveLength(2);
		expect(runEvents).toEqual(["pause"]);
	});

	it("leaves no run open once dispose completes before the aside's own turn has finished its end", async () => {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", true);
		const { session, runEvents } = harness;
		// That turn's agent_end maintenance outlasts dispose's drains.
		const maintenance = Promise.withResolvers<void>();
		const onAgentEndSpy = spyOn(session.goalRuntime, "onAgentEnd").mockImplementation(() => maintenance.promise);
		try {
			session.beginDispose();
			expect(runEvents).toEqual(["pause"]);
			const disposed = session.dispose({ drainTimeoutMs: 50 });
			releaseStream();
			await disposed;
			expect(runEvents).toEqual(["pause"]);
			expect(session.isRunActive).toBe(false);

			// The held maintenance finishes after dispose and routes that turn's loop end. Without the disposal guard
			// in #openRun that routing reopens a run on the disposed session, which #checkRun never ends, and the
			// assertions below fail.
			maintenance.resolve();
			await session.waitForIdle();
			await setImmediate();
			expect(runEvents).toEqual(["pause"]);
			expect(session.isRunActive).toBe(false);
		} finally {
			releaseStream();
			maintenance.resolve();
			onAgentEndSpy.mockRestore();
		}
	}, 30_000);

	it("abandons its run when disposal cancels a wake that has not started its turn", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_DISPOSED_IN_WAIT"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, runEvents } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// The wake holds its records but has claimed no turn: disposal cancels it, and abandons the run.
			session.beginDispose();
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(false);
			yieldWait.release();
			await extensionTurn;
			await session.dispose();
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(runEvents).toEqual([]);
	});

	it("gives an aside admitted before disposal its one turn when disposal comes during its normalization, and abandons the run", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		let admitted: Promise<boolean> | undefined;
		const harness = await createHarness(async () => {
			if (admitted) return;
			admitted = harness.session
				.sendCustomMessage(imageCard("CARD_ADMITTED_AT_DISPOSE"), { deliverAs: "aside", triggerTurn: true })
				.catch(() => false);
		});
		const { session, mock, runEvents } = harness;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// A send admitted before disposal still runs to a settled turn; disposal abandons the run it held open.
			session.beginDispose();
			expect(session.isRunActive).toBe(false);
			releaseNormalize.resolve();
			expect(await admitted).toBe(true);
			await session.dispose();
		} finally {
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("CARD_ADMITTED_AT_DISPOSE");
		expect(runEvents).toEqual([]);
	});

	it("starts no turn for a wake whose turn observer disposes the session", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_OBSERVED_DISPOSE"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			// The observer runs just before the wake claims its turn, and can end the session from there. It is
			// installed only now: the extension turn's own setup observes that turn too.
			harness.session.setIrcWakeTurnObserver(() => {
				harness.session.beginDispose();
				return () => {};
			});
		});
		const { session, mock, runEvents } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		let context = "";
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;
			yieldWait.release();
			await extensionTurn;
			await settle(session);
			// Read before dispose() completes, which clears the agent's state.
			context = JSON.stringify(session.agent.state.messages);
			await session.dispose();
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		// The records are discarded with the disposed session, as a dispose discards what its wakes still hold.
		expect(mock.calls).toHaveLength(1);
		expect(context).not.toContain("CARD_OBSERVED_DISPOSE");
		expect(runEvents).toEqual([]);
	});

	/** Registers an idle background delivery kind whose `build` runs `onBuild` before returning its message. */
	function registerDelivery(target: AgentSession, onBuild?: () => void): void {
		target.yieldQueue.register<string>("test-delivery", {
			build: entries => {
				onBuild?.();
				return {
					role: "custom",
					customType: "test-delivery",
					content: entries.join("\n"),
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				};
			},
		});
	}

	it("starts no idle delivery turn when the delivery's builder disposes the session", async () => {
		const { session, mock, runEvents } = await createHarness();
		registerDelivery(session, () => session.beginDispose());
		const discarded = expect(
			session.yieldQueue.enqueueWithReceipt("test-delivery", "DELIVERY_BUILT_AT_DISPOSE"),
		).rejects.toThrow("Session disposed before the records reached it");
		await settle(session);

		// The delivery is discarded with its receipt, as a delivery whose session is disposed before its turn is.
		await discarded;
		expect(persisted(session, "DELIVERY_BUILT_AT_DISPOSE")).toBe(false);
		await session.dispose();
		expect(mock.calls).toHaveLength(0);
		expect(runEvents).toEqual([]);
	});

	it("starts no idle delivery turn when its turn observer disposes the session", async () => {
		const { session, mock, runEvents } = await createHarness();
		registerDelivery(session);
		session.setIrcWakeTurnObserver(() => {
			session.beginDispose();
			return undefined;
		});
		const discarded = expect(
			session.yieldQueue.enqueueWithReceipt("test-delivery", "DELIVERY_OBSERVED_AT_DISPOSE"),
		).rejects.toThrow("Session disposed before the records reached it");
		await settle(session);

		await discarded;
		expect(persisted(session, "DELIVERY_OBSERVED_AT_DISPOSE")).toBe(false);
		await session.dispose();
		expect(mock.calls).toHaveLength(0);
		expect(runEvents).toEqual([]);
	});

	it("starts no queued resume when its turn observer disposes the session, and abandons the run", async () => {
		let queued = false;
		const harness = await createHarness(async () => {
			if (queued) return;
			queued = true;
			// After the run's last queue poll: only a queued resume delivers this steer.
			await harness.session.sendCustomMessage(card("STEER_AT_STOP"));
			// Installed only now: the extension turn's own setup observes that turn too.
			harness.session.setIrcWakeTurnObserver(() => {
				harness.session.beginDispose();
				return undefined;
			});
		});
		const { session, mock, runEvents } = harness;
		await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		await settle(session);
		await session.dispose();

		// The run waited for the resume; disposal cancelled that resume and abandons the run, with no end.
		expect(mock.calls).toHaveLength(1);
		expect(runEvents).toEqual([]);
	});

	it("ends its run once when an interrupt withdraws a queued steer before its resume starts", async () => {
		let queued = false;
		const harness = await createHarness(async () => {
			if (queued) return;
			queued = true;
			await harness.session.sendCustomMessage(card("STEER_WITHDRAWN"));
		});
		const { session, mock, runEvents } = harness;
		// Holds the resume before it takes the steer from the queue, so before its turn starts. The extension turn polls
		// the queue only before the steer is queued, so only the resume holds here.
		const resumeReached = Promise.withResolvers<void>();
		const releaseResume = Promise.withResolvers<void>();
		let held = false;
		const removeHook = session.agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (!queued || held) return;
			held = true;
			resumeReached.resolve();
			await releaseResume.promise;
		});
		let extensionTurn: Promise<boolean> | undefined;
		try {
			// The send may wait for the resume it leaves behind, so it is awaited only once that resume is released.
			extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await resumeReached.promise;
			expect(runEvents).toEqual([]);
			expect(session.isRunActive).toBe(true);

			// An editor-restoring Esc takes the steer back: nothing is left for the resume to run.
			session.clearQueue({ forInterrupt: true });
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			releaseResume.resolve();
			await aborted;
			await extensionTurn;
			await settle(session);
		} finally {
			releaseResume.resolve();
			removeHook();
			await extensionTurn?.catch(() => {});
		}

		expect(mock.calls).toHaveLength(1);
		expect(runEvents).toEqual(["end"]);
	});

	it("starts no turn for a triggerTurn aside sent after disposal began", async () => {
		const { session, mock, runEvents } = await createHarness();
		session.beginDispose();
		const sent = await session.sendCustomMessage(card("CARD_AFTER_DISPOSE"), {
			deliverAs: "aside",
			triggerTurn: true,
		});
		await session.dispose();

		expect(sent).toBe(false);
		expect(mock.calls).toHaveLength(0);
		expect(runEvents).toEqual([]);
	});

	// A turn that runs on a disposing session opens a run disposal abandons: it publishes no end.
	it("gives a triggerTurn aside sent just before disposal began its one turn", async () => {
		const { session, mock, runEvents } = await createHarness();
		const sending = session.sendCustomMessage(card("CARD_BEFORE_DISPOSE"), { deliverAs: "aside", triggerTurn: true });
		session.beginDispose();
		expect(await sending).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("CARD_BEFORE_DISPOSE");
		expect(runEvents).toEqual([]);
	});

	it("drops a prompt made after disposal began, with no turn", async () => {
		const { session, mock, runEvents } = await createHarness();
		session.beginDispose();
		const refused = await session.prompt("PROMPT_AFTER_DISPOSE", { throwOnDrop: true }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await session.dispose();

		expect(mock.calls).toHaveLength(0);
		expect(runEvents).toEqual([]);
		expect(refused).toBeInstanceOf(PromptDroppedError);
	});

	it("finishes a prompt admitted just before disposal began", async () => {
		const { session, mock, runEvents } = await createHarness();
		const prompting = session.prompt("PROMPT_BEFORE_DISPOSE", { throwOnDrop: true });
		session.beginDispose();
		expect(await prompting).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("PROMPT_BEFORE_DISPOSE");
		expect(runEvents).toEqual([]);
	});

	it("drops a custom prompt made after disposal began, with no turn", async () => {
		const { session, mock, runEvents } = await createHarness();
		session.beginDispose();
		const refused = await session.promptCustomMessage(card("CUSTOM_AFTER_DISPOSE"), { throwOnDrop: true }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await session.dispose();

		expect(mock.calls).toHaveLength(0);
		expect(runEvents).toEqual([]);
		expect(refused).toBeInstanceOf(PromptDroppedError);
	});

	it("finishes a custom prompt admitted just before disposal began", async () => {
		const { session, mock, runEvents } = await createHarness();
		const prompting = session.promptCustomMessage(card("CUSTOM_BEFORE_DISPOSE"), { throwOnDrop: true });
		session.beginDispose();
		expect(await prompting).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("CUSTOM_BEFORE_DISPOSE");
		expect(runEvents).toEqual([]);
	});

	/** Runs `onFirst` in the usage check of the next turn this session prepares, the last wait before the turn starts. */
	function interruptFirstPreparation(onFirst: () => void): () => void {
		let fired = false;
		const spy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
			if (!fired) {
				fired = true;
				onFirst();
			}
			return false;
		});
		return () => spy.mockRestore();
	}

	// Only a send that asked for a turn finishes it through disposal: an aside sent without `triggerTurn` that starts a
	// turn only because the session was idle gets none once disposal begins in its preparation.
	for (const triggerTurn of [true, false]) {
		const name = triggerTurn
			? "gives an aside sent with triggerTurn its one turn when disposal begins in its first preparation"
			: "starts no turn for an aside sent without triggerTurn when disposal begins in its first preparation";
		it(name, async () => {
			const { session, mock, runEvents } = await createHarness();
			const restore = interruptFirstPreparation(() => session.beginDispose());
			try {
				const sent = await session.sendCustomMessage(card("CARD_DISPOSED_IN_PREPARATION"), {
					deliverAs: "aside",
					triggerTurn,
				});
				expect(sent).toBe(triggerTurn);
				await session.dispose();
			} finally {
				restore();
			}

			if (triggerTurn) {
				expect(mock.calls).toHaveLength(1);
				expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("CARD_DISPOSED_IN_PREPARATION");
			} else {
				expect(mock.calls).toHaveLength(0);
			}
			expect(runEvents).toEqual([]);
		});
	}

	it("starts no turn for a triggerTurn aside whose first preparation an Esc stops while disposal begins in it", async () => {
		const { session, mock } = await createHarness();
		let aborting: Promise<unknown> | undefined;
		const restore = interruptFirstPreparation(() => {
			aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
			session.beginDispose();
		});
		try {
			const sent = await session.sendCustomMessage(card("CARD_ESC_AND_DISPOSE_IN_PREPARATION"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await aborting;
			expect(sent).toBe(false);
			await session.dispose();
		} finally {
			restore();
		}

		expect(mock.calls).toHaveLength(0);
	});

	it.each([
		{ deliverAs: "aside", triggerTurn: true },
		{ deliverAs: "aside", triggerTurn: false },
		{ deliverAs: undefined, triggerTurn: true },
	] as const)(
		"keeps a card once when an Esc stops its turn while a run that started meanwhile still ends: %o",
		async options => {
			const streaming = Promise.withResolvers<void>();
			const unwinding = Promise.withResolvers<void>();
			const { session, mock } = await createHarness();
			const removeHook = session.agent.addBeforeModelCallHook(async () => {
				streaming.resolve();
				await unwinding.promise;
			});
			const check = Promise.withResolvers<void>();
			const checking = Promise.withResolvers<void>();
			const spy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
				checking.resolve();
				await check.promise;
				return false;
			});
			try {
				const sending = session.sendCustomMessage(card("CARD_ONCE"), options);
				await checking.promise;
				const running = session.agent.prompt({ role: "user", content: "other run", timestamp: Date.now() });
				await streaming.promise;
				const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
				check.resolve();
				expect(await sending).toBe(false);
				unwinding.resolve();
				await Promise.all([running, aborting]);
				removeHook();
				await settle(session);
				await session.prompt("next");
				await settle(session);
			} finally {
				spy.mockRestore();
			}

			expect(
				session.agent.state.messages.filter(message => JSON.stringify(message).includes("CARD_ONCE")),
			).toHaveLength(1);
			expect(JSON.stringify(mock.calls.at(-1)!.context.messages).split("CARD_ONCE")).toHaveLength(2);
		},
	);

	it.each([
		{ deliverAs: "aside", triggerTurn: true },
		{ deliverAs: undefined, triggerTurn: true },
	] as const)(
		"gives a person's message to the run that took the agent while its turn was prepared: %o",
		async options => {
			const { session, mock } = await createHarness();
			const check = Promise.withResolvers<void>();
			const checking = Promise.withResolvers<void>();
			const spy = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
				checking.resolve();
				await check.promise;
				return false;
			});
			const streaming = Promise.withResolvers<void>();
			const answering = Promise.withResolvers<void>();
			const removeHook = session.agent.addBeforeModelCallHook(async () => {
				streaming.resolve();
				await answering.promise;
			});
			try {
				const sending = session.sendCustomMessage(
					{ ...card("TO_OTHER_RUN"), display: true, attribution: "user" },
					options,
				);
				await checking.promise;
				const running = session.agent.prompt({ role: "user", content: "other run", timestamp: Date.now() });
				await streaming.promise;
				check.resolve();
				expect(await sending).toBe(false);
				answering.resolve();
				await running;
				removeHook();
				await settle(session);
			} finally {
				spy.mockRestore();
			}

			const stored = session.agent.state.messages.filter(message =>
				JSON.stringify(message).includes("TO_OTHER_RUN"),
			);
			expect(stored).toHaveLength(1);
			expect(JSON.stringify(mock.calls.at(-1)!.context.messages).split("TO_OTHER_RUN")).toHaveLength(2);
		},
	);

	it("gives a person's message its turn when the run that took the agent ends as the message is refused", async () => {
		const { session, mock } = await createHarness();
		const check = Promise.withResolvers<void>();
		const checking = Promise.withResolvers<void>();
		const streaming = Promise.withResolvers<void>();
		const answering = Promise.withResolvers<void>();
		const usage = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
			checking.resolve();
			await check.promise;
			return false;
		});
		const removeHook = session.agent.addBeforeModelCallHook(async () => {
			streaming.resolve();
			await answering.promise;
		});
		const start = session.agent.prompt.bind(session.agent) as (message: AgentMessage) => Promise<void>;
		let other: Promise<void> | undefined;
		const prompt = spyOn(session.agent, "prompt").mockImplementation((async (message: AgentMessage) => {
			try {
				await start(message);
			} catch (error) {
				answering.resolve();
				await other;
				throw error;
			}
		}) as typeof session.agent.prompt);
		try {
			const sending = session.sendCustomMessage(
				{ ...card("AFTER_OTHER_RUN"), display: true, attribution: "user" },
				{ triggerTurn: true },
			);
			await checking.promise;
			other = start({ role: "user", content: "other run", timestamp: Date.now() });
			await streaming.promise;
			check.resolve();
			expect(await sending).toBe(false);
			answering.resolve();
			await other;
			removeHook();
			await settle(session);
		} finally {
			usage.mockRestore();
			prompt.mockRestore();
		}

		expect(
			session.agent.state.messages.filter(message => JSON.stringify(message).includes("AFTER_OTHER_RUN")),
		).toHaveLength(1);
		expect(JSON.stringify(mock.calls.at(-1)!.context.messages).split("AFTER_OTHER_RUN")).toHaveLength(2);
	});

	it("gives a triggerTurn aside that waits out a history replacement its turn", async () => {
		const { session, mock, runEvents } = await createHarness();
		const compaction = holdIdleCompaction();
		try {
			compaction.arm();
			const sending = session.sendCustomMessage(card("CARD_AT_BARRIER"), { deliverAs: "aside", triggerTurn: true });
			await compaction.reached;
			compaction.release();
			expect(await sending).toBe(true);
			await settle(session);
		} finally {
			compaction.release();
			compaction.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(runEvents).toEqual(["end"]);
	});

	it("keeps the turn of a triggerTurn aside an Esc meets while it waits out a history replacement", async () => {
		const { session, mock, runEvents } = await createHarness();
		const compaction = holdIdleCompaction();
		try {
			compaction.arm();
			const sending = session.sendCustomMessage(card("CARD_ESC_AT_BARRIER"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
			await compaction.reached;
			// The Esc comes before the aside's own turn setup begins: it stops nothing of this aside's.
			const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
			compaction.release();
			expect(await sending).toBe(true);
			await aborting;
			await settle(session);
		} finally {
			compaction.release();
			compaction.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("CARD_ESC_AT_BARRIER");
		expect(runEvents).toEqual(["end"]);
	});
});
