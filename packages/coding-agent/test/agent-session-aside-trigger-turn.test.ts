import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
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
 * that turn is being prepared folds it. `agent_end` is tagged non-terminal only when a stranded
 * aside will start a turn.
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
		/** `isTerminal` of every `agent_end` the session published, in order. */
		agentEnds: Array<boolean | undefined>;
	}

	/**
	 * `onSessionStop` runs while the finished run still holds the session: after the loop's last aside poll, before it settles.
	 * `responses` answer the first model requests; later ones answer "Acknowledged.".
	 */
	async function createHarness(onSessionStop?: () => Promise<void>, responses?: MockResponse[]): Promise<Harness> {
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
		if (onSessionStop) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("session_stop", async () => {
						await onSessionStop();
					});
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
		const agentEnds: Array<boolean | undefined> = [];
		session.subscribe(event => {
			if (event.type === "agent_end") agentEnds.push(event.isTerminal);
		});
		return { session, mock, modelRegistry, agentEnds };
	}

	function card(content: string) {
		return { customType: "ext-card", content, display: false, attribution: "agent" as const };
	}

	/** Waits until no run and no prompt setup or wake turn holds the session. */
	async function settle(target: AgentSession): Promise<void> {
		do {
			await target.waitForIdle();
			await setImmediate();
		} while (target.isStreaming);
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
		const { session, mock, modelRegistry, agentEnds } = await createHarness();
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
		expect(agentEnds).toEqual([true]);
	});

	it("gets a turn when it lands after a run's last aside poll, and that run's agent_end says so", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_AFTER_POLL"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, agentEnds, modelRegistry } = harness;
		await interruptPromptInSetup(session, modelRegistry);

		// An extension turn runs with the earlier interrupt's suppression still in effect.
		expect(await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true })).toBe(true);
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_AFTER_POLL")).toBe(1);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("CARD_AFTER_POLL");
		expect(agentEnds).toEqual([false, true]);
	});

	// A broadcast starts no agent (INFRA-10195): a broadcast leg stranded after the run's last aside poll goes into
	// the conversation without a turn. A peer's direct message stranded the same way keeps its turn.
	it.each([
		{ address: "all", calls: 1, carrying: 0, ends: [true] },
		{ address: "StrandedChild", calls: 2, carrying: 1, ends: [false, true] },
	])(
		"a message to $address that lands after a run's last aside poll makes $calls model call(s)",
		async ({ address, calls, carrying, ends }) => {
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
				expect(harness.agentEnds).toEqual([...ends]);
			} finally {
				registry.unregister("StrandedChild");
				registry.unregister("StrandedMain");
			}
		},
	);

	it("in plan mode, an aside without triggerTurn stranded after a run's last aside poll folds, and that run's agent_end is terminal", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("PASSIVE_AFTER_POLL"), { deliverAs: "aside" });
		});
		const { session, mock, agentEnds } = harness;
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });

		await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		await settle(session);

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "PASSIVE_AFTER_POLL")).toBe(true);
		expect(agentEnds).toEqual([true]);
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

	it("in plan mode, a triggerTurn aside stranded after a run's last aside poll gets a turn and a non-terminal agent_end", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("PLAN_AFTER_POLL"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, agentEnds } = harness;
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });

		await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("PLAN_AFTER_POLL");
		expect(agentEnds).toEqual([false, true]);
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

			releaseHold();
			await settle(session);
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
		const { session, mock, agentEnds } = harness;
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
		// The run published its end non-terminal for the turn the aside asked for; that turn settles it.
		expect(agentEnds).toEqual([false, true]);
	});

	it("in an ACP session, one that lands after the run it was sent during has ended waits for the client's next turn", async () => {
		const { session, mock, modelRegistry } = await createHarness();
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
		let keyLookup: HeldKeyLookup | undefined;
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
			// A client prompt's setup holds the session while the switch is paused.
			keyLookup = holdNextKeyLookup(modelRegistry);
			const refused = session.prompt("CLIENT_SETUP");
			await keyLookup.requested;
			expect(session.isStreaming).toBe(true);

			// The aside finds the session busy and waits out the generation change, past the prompt's end.
			releaseNormalize.resolve();
			await setImmediate();
			keyLookup.resolve(undefined);
			await expect(refused).rejects.toThrow("No API key");
			failSwitch.resolve();
			await expect(switched).rejects.toThrow("forced switch failure");
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			failSwitch.resolve();
			keyLookup?.resolve(undefined);
			keyLookup?.restore();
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

	it("is dropped when a new session starts while its turn waits for a work-pool yield change, and the end it held open settles", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_BEFORE_NEW"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, agentEnds } = harness;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;
			expect(agentEnds).toEqual([false]);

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
		// No queue and no run of the outgoing session remain to publish that end.
		expect(agentEnds).toEqual([false, true]);
	});

	it("in an ACP session, one whose client prompt ends during the work-pool wait waits for the next client turn, and the end it held open settles", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_AFTER_CLIENT_TURN"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, agentEnds } = harness;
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
		expect(agentEnds).toEqual([false, true]);

		await session.prompt("NEXT_CLIENT_PROMPT");
		await settle(session);
		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_AFTER_CLIENT_TURN")).toBe(1);
	});

	it("keeps its run's agent_end open while image normalization outlasts the run", async () => {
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
		const { session, mock, agentEnds } = harness;
		try {
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);

			// The turn the aside asked for is still being prepared, so that run did not end the work.
			expect(mock.calls).toHaveLength(1);
			expect(agentEnds).toEqual([false]);

			releaseNormalize.resolve();
			await settle(session);
		} finally {
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_SLOW_IMAGE")).toBe(1);
		expect(agentEnds).toEqual([false, true]);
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
		const { session, mock, agentEnds } = await createHarness();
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
		expect(agentEnds).toEqual([true]);
	});

	it("gets a turn when an idle Esc lands during that load with no plan mode", async () => {
		const { session, mock, agentEnds } = await createHarness();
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
		expect(agentEnds).toEqual([true]);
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

	it("holds no agent_end of the session that replaced its own open", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const { session, mock, agentEnds } = await createHarness();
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
			expect(agentEnds).toEqual([true]);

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

	it("keeps the agent_end of the session it lands in open when a new session starts during startup extension loading", async () => {
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const { session, mock, agentEnds } = await createHarness();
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
			expect(agentEnds).toEqual([false]);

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
		expect(agentEnds).toEqual([false, true]);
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

	it("gives a parked aside its turn when an idle Esc lands before the pool clears, and that turn settles the end held open for it", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, agentEnds } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(session.ircWakesPending).toBe(true);
			expect(agentEnds).toEqual([false]);

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await session.setWorkPoolYieldItems([]);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_PARKED")).toBe(1);
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles that end when plan mode folds every parked record as the pool clears", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_PLAN"), { deliverAs: "aside" });
		});
		const { session, mock, agentEnds } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(agentEnds).toEqual([false]);

			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			await session.setWorkPoolYieldItems([]);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_PARKED_PLAN")).toBe(true);
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles the replacement session's end while an aside of the session it replaced is still admitted", async () => {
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
		const { session, mock, agentEnds } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			// The image-bearing send belongs to the transcript the new session replaces, and stays
			// admitted across it: it promises the replacement nothing.
			void session.sendCustomMessage(imageCard("CARD_OLD_SESSION"), { deliverAs: "aside", triggerTurn: true });
			await normalizeStarted.promise;
			expect(await session.newSession()).toBe(true);

			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(agentEnds).toEqual([false]);

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await session.setWorkPoolYieldItems([]);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		// The parked aside's own turn settles the replacement session's end.
		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_PARKED_NEW")).toBe(1);
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles that end when an Esc in the usage preflight folds the aside its run waited for", async () => {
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
		const { session, mock, agentEnds } = harness;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);
			expect(agentEnds).toEqual([false]);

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
		expect(agentEnds).toEqual([false, true]);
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

	it("settles the run's end when a new session drops the aside its admission held open", async () => {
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
		const { session, mock, agentEnds } = harness;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);
			// The run ended non-terminal for the turn the admitted aside asked for.
			expect(agentEnds).toEqual([false]);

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
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles the end it held open when a new session commits after its wake re-queued the records", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_REQUEUED_BY_NEW"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, agentEnds } = harness;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		const yieldWait = holdWorkPoolYieldWait(session);
		const transition = holdSessionTransition(session);
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;
			expect(agentEnds).toEqual([false]);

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

		// The commit cleared the queue, so no record and no turn remain to publish that end.
		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_REQUEUED_BY_NEW")).toBe(false);
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles the end it held open when a new session commits while its wake waits out an idle compaction", async () => {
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
		const { session, mock, agentEnds } = harness;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await compaction.reached;
			expect(agentEnds).toEqual([false]);

			// The new session clears the IRC queues and the transcript the aside belonged to; the
			// wake's records live only in the parked closure, so the commit leaves nothing to wake.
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
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles the end it held open when a new session discards the parked record that promised the turn", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_POOL"), { deliverAs: "aside", triggerTurn: true });
		});
		const { session, mock, agentEnds } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(session.ircWakesPending).toBe(true);
			expect(agentEnds).toEqual([false]);

			// The record waits for the pool to clear; the new session discards it instead.
			expect(await session.newSession()).toBe(true);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_PARKED_POOL")).toBe(false);
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles the end it held open when a session switch discards the parked record that promised the turn", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_SWITCH"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, agentEnds } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(agentEnds).toEqual([false]);

			expect(await session.switchSession(path.join(tempDir.path(), "switch-target.jsonl"))).toBe(true);
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles the end it held open when a context reset discards the parked record that promised the turn", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_PARKED_RESET"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, agentEnds } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			await parkStrandedAsideBehindPool(session, yieldWait);
			expect(agentEnds).toEqual([false]);

			// A context reset bumps the session generation like /new, so the parked record belongs
			// to a transcript that no longer exists and no turn of this run's can follow.
			expect(await session.resetSessionContext()).toBeDefined();
			await settle(session);
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(agentEnds).toEqual([false, true]);
		// The reset discarded the record itself, not only the end it held open.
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
		/** Settles once `abort` has begun and not yet flushed the run's end. Fails if `abort` ends without
		 *  reaching the hold: the window is then gone, and the test would only wait out its timeout. */
		reachedIn(abort: Promise<void>): Promise<void>;
		release(): void;
		restore(): void;
	}

	/** Holds the cleanup of the first `SessionMaintenance.abortForSessionAbort()`, the cancel `abort()`
	 *  makes and awaits before `#resetInFlight()` flushes the deferred `agent_end`. That window is where a
	 *  background send reaches the session while the interrupt is in flight. The cancel itself still runs. */
	function holdAbortCleanup(): HeldAbortCleanup {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const abortForSessionAbort = SessionMaintenance.prototype.abortForSessionAbort;
		let held = true;
		const spy = spyOn(SessionMaintenance.prototype, "abortForSessionAbort").mockImplementation(function (
			this: SessionMaintenance,
			reason?: string,
		) {
			const cleanup = abortForSessionAbort.call(this, reason);
			if (!held) return cleanup;
			held = false;
			reached.resolve();
			return release.promise.then(() => cleanup);
		});
		return {
			reachedIn: abort =>
				Promise.race([
					reached.promise,
					abort.then(() => {
						if (held) throw new Error("abort() ended without SessionMaintenance.abortForSessionAbort()");
					}),
				]),
			release: () => release.resolve(),
			restore: () => spy.mockRestore(),
		};
	}

	it("keeps the end of the run an Esc stopped open for one sent while that abort unwinds", async () => {
		const { session, mock, agentEnds } = await createHarness();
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
			await abortCleanup.reachedIn(aborted);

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

		// The stopped run's end is published before that turn starts, so it must say a
		// continuation follows; the turn then settles it.
		expect(requestsContaining(mock, "CARD_DURING_ABORT")).toBe(1);
		expect(agentEnds).toEqual([false, true]);
	});

	it("keeps the end of a run inside a mode-exit teardown open for the aside that teardown parks", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_AT_MODE_EXIT"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, agentEnds } = harness;

		// Leaving a mode (Vibe, plan) runs its teardown with both drains suppressed. The turn below
		// ends inside that window, so the aside stranded after its last poll is parked, not dropped:
		// the teardown resumes it as soon as the suppression lifts.
		await session.runModeExitTeardown(async () => {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		});
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_AT_MODE_EXIT")).toBe(1);
		// That parked turn runs after the teardown, so the run's own end must not have claimed to
		// be the last one: a subscriber that stopped waiting there would miss the turn.
		expect(agentEnds).toEqual([false, true]);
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
		const { session, mock, agentEnds } = harness;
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
		// One terminal end, published by the turn that actually ran. A second one from the failed
		// send would tell every subscriber the run was over while that turn was still coming.
		expect(agentEnds).toEqual([false, true]);
	});

	it("gets a terminal end when disposal cancels the turn a mode exit had parked", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_AT_DISPOSE"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, agentEnds } = harness;

		// The teardown's suppression parks the stranded record; disposing inside it is the one
		// cancellation no resume follows, so nothing else is left to publish the end.
		await session.runModeExitTeardown(async () => {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			session.beginDispose();
		});
		await settle(session);

		expect(mock.calls).toHaveLength(1);
		expect(persisted(session, "CARD_AT_DISPOSE")).toBe(true);
		expect(agentEnds).toEqual([false, true]);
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
		const { session, mock, agentEnds } = harness;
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
			expect(agentEnds).toEqual([false]);

			releaseWakeStream.resolve();
			await settle(session);
		} finally {
			releaseWakeStream.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_IN_RUNNING_WAKE")).toBe(1);
		expect(agentEnds).toEqual([false, true]);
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
		const { session, mock, agentEnds } = harness;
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
			expect(agentEnds).toEqual([false]);

			// The aside's own turn starts and is held mid-stream. Its record is in no queue now: it
			// belongs to that turn, which is the continuation the end above was left open for.
			releaseNormalize.resolve();
			await asideStreamReached.promise;

			// Plan mode makes the aside below fold rather than wake, so the resume its send triggers
			// finds nothing queued that owes a turn — and must still not end the run.
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			expect(await session.sendCustomMessage(card("PLAIN_ASIDE"), { deliverAs: "aside" })).toBe(false);
			expect(agentEnds).toEqual([false]);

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
		expect(agentEnds).toEqual([false, true]);
	});

	it("keeps the end open across the park a cancelled preflight makes on a running transition", async () => {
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
		const { session, mock, agentEnds } = harness;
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
			expect(agentEnds).toEqual([false]);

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
			expect(agentEnds).toEqual([false]);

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
		expect(agentEnds).toEqual([false, true]);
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
	 * accounting through an Esc, so every later `agent_end` awaits the goal ledger before it
	 * publishes the end, as a session with a goal does.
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

	it("publishes one terminal end when an Esc stops the turn it got after an Esc in its wait", async () => {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", true);
		const { session, mock, agentEnds } = harness;
		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		releaseStream();
		await aborted;
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_OWN_TURN")).toBe(1);
		// The stopped turn's own end closes the run: the end held open for it must not also be
		// published terminal ahead of it.
		expect(agentEnds).toEqual([false, true]);
	});

	it("publishes one terminal end when an Esc stops that turn in its preparation before the model call", async () => {
		const { harness } = await holdOwnAsideTurn("preparation", true);
		const { session, mock, agentEnds } = harness;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await settle(session);

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(session.agent.state.messages)).toContain("CARD_OWN_TURN");
		expect(agentEnds).toEqual([false, true]);
	});

	it("publishes one terminal end when an Esc stops its turn with no earlier interrupt", async () => {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", false);
		const { session, mock, agentEnds } = harness;
		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		releaseStream();
		await aborted;
		await settle(session);

		expect(mock.calls).toHaveLength(2);
		expect(requestsContaining(mock, "CARD_OWN_TURN")).toBe(1);
		expect(agentEnds).toEqual([false, true]);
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

	it("keeps a stopped turn's end open for a triggerTurn aside queued while it ran, after an Esc in its wait", async () => {
		const { mock, agentEnds } = await stopOwnTurnWithSuccessorQueued(true);

		expect(mock.calls).toHaveLength(3);
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("CARD_SUCCESSOR");
		// The stopped turn's end comes while the queued aside still owes its turn: only the end of
		// that turn is terminal.
		expect(agentEnds).toEqual([false, false, true]);
	});

	it("keeps a stopped turn's end open for a triggerTurn aside queued while it ran", async () => {
		const { mock, agentEnds } = await stopOwnTurnWithSuccessorQueued(false);

		expect(mock.calls).toHaveLength(3);
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("CARD_SUCCESSOR");
		expect(agentEnds).toEqual([false, false, true]);
	});

	it("publishes a disposed session's last end terminal although a steer stays queued", async () => {
		const { session, mock, agentEnds } = await createHarness(undefined, [
			{ content: ["Acknowledged."], usage: { input: 10, output: 5 } },
		]);
		// The first turn spends the goal's budget, so later ends await the goal ledger (see holdOwnAsideTurn).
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

		// No turn takes the steer once the session is disposed, so the stopped wake's end is the last.
		expect(mock.calls).toHaveLength(2);
		expect(agentEnds).toEqual([true, true]);
	});

	/** Disposes the session while the aside's own wake turn, started after an Esc in its wait, holds its records mid-stream. */
	async function disposeDuringOwnTurn(queueSteer: boolean): Promise<Harness> {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", true);
		const { session, agentEnds } = harness;
		if (queueSteer) expect(await session.sendCustomMessage(card("QUEUED_STEER"))).toBe(false);
		session.beginDispose();
		// That turn still holds its records: disposal leaves the end held open for it to that turn's own end.
		expect(agentEnds).toEqual([false]);
		const aborted = session.abort();
		releaseStream();
		await aborted;
		await session.dispose();
		return harness;
	}

	it("leaves the end it held open to the aside's own turn when disposal stops that turn", async () => {
		const { mock, agentEnds } = await disposeDuringOwnTurn(false);

		expect(mock.calls).toHaveLength(2);
		expect(agentEnds).toEqual([false, true]);
	});

	it("leaves the end it held open to the aside's own turn when disposal stops it with a steer queued", async () => {
		const { mock, agentEnds } = await disposeDuringOwnTurn(true);

		expect(mock.calls).toHaveLength(2);
		expect(agentEnds).toEqual([false, true]);
	});

	it("leaves no end open once dispose completes before the aside's own turn has published its end", async () => {
		const { harness, releaseStream } = await holdOwnAsideTurn("stream", true);
		const { session, agentEnds } = harness;
		// That turn's agent_end maintenance outlasts dispose's drains, so its own end never reaches subscribers.
		const maintenance = Promise.withResolvers<void>();
		const onAgentEndSpy = spyOn(session.goalRuntime, "onAgentEnd").mockImplementation(() => maintenance.promise);
		try {
			session.beginDispose();
			expect(agentEnds).toEqual([false]);
			const disposed = session.dispose({ drainTimeoutMs: 50 });
			releaseStream();
			await disposed;
			expect(agentEnds).toEqual([false, true]);
		} finally {
			releaseStream();
			maintenance.resolve();
			onAgentEndSpy.mockRestore();
		}
	}, 30_000);

	it("settles the end it held open once when disposal cancels a wake that has not started its turn", async () => {
		let sent = false;
		const harness = await createHarness(async () => {
			if (sent) return;
			sent = true;
			await harness.session.sendCustomMessage(card("CARD_DISPOSED_IN_WAIT"), {
				deliverAs: "aside",
				triggerTurn: true,
			});
		});
		const { session, mock, agentEnds } = harness;
		const yieldWait = holdWorkPoolYieldWait(session);
		try {
			const extensionTurn = session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await yieldWait.reached;
			expect(agentEnds).toEqual([false]);

			// The wake holds its records but has claimed no turn: disposal cancels it.
			session.beginDispose();
			expect(agentEnds).toEqual([false, true]);
			yieldWait.release();
			await extensionTurn;
			await session.dispose();
		} finally {
			yieldWait.release();
			yieldWait.restore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(agentEnds).toEqual([false, true]);
	});

	it("gives an aside admitted before disposal its one turn when disposal comes during its normalization, and ends the run once", async () => {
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
		const { session, mock, agentEnds } = harness;
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await normalizeStarted.promise;
			await settle(session);
			expect(agentEnds).toEqual([false]);

			// A send admitted before disposal still runs to a settled turn: the end held open for it stays open.
			session.beginDispose();
			expect(agentEnds).toEqual([false]);
			releaseNormalize.resolve();
			expect(await admitted).toBe(true);
			await session.dispose();
		} finally {
			releaseNormalize.resolve();
			normalizeSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("CARD_ADMITTED_AT_DISPOSE");
		expect(agentEnds).toEqual([false, true]);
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
		});
		const { session, mock, agentEnds } = harness;
		// The observer runs just before the wake claims its turn, and can end the session from there.
		session.setIrcWakeTurnObserver(() => {
			session.beginDispose();
			return () => {};
		});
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
		expect(agentEnds).toEqual([false, true]);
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
		const { session, mock, agentEnds } = await createHarness();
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
		expect(agentEnds).toEqual([]);
	});

	it("starts no idle delivery turn when its turn observer disposes the session", async () => {
		const { session, mock, agentEnds } = await createHarness();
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
		expect(agentEnds).toEqual([]);
	});

	it("starts no queued resume when its turn observer disposes the session, and ends the run once", async () => {
		let queued = false;
		const harness = await createHarness(async () => {
			if (queued) return;
			queued = true;
			// After the run's last queue poll: only a queued resume delivers this steer.
			await harness.session.sendCustomMessage(card("STEER_AT_STOP"));
		});
		const { session, mock, agentEnds } = harness;
		session.setIrcWakeTurnObserver(() => {
			session.beginDispose();
			return undefined;
		});
		await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
		await settle(session);
		await session.dispose();

		// The run's end was left open for the resume; disposal cancelled it, so that end settles.
		expect(mock.calls).toHaveLength(1);
		expect(agentEnds).toEqual([false, true]);
	});

	it("settles the end a queued steer held open when an interrupt withdraws that steer before its resume starts", async () => {
		let queued = false;
		const harness = await createHarness(async () => {
			if (queued) return;
			queued = true;
			await harness.session.sendCustomMessage(card("STEER_WITHDRAWN"));
		});
		const { session, mock, agentEnds } = harness;
		// Holds the resume in its preparation (the stored prompt it settles before continuing), before it claims a
		// turn. The extension turn's own preparation settles it before the first request, so only a later call holds.
		const resumeReached = Promise.withResolvers<void>();
		const releaseResume = Promise.withResolvers<void>();
		const applyPendingPrompt = session.applyPendingPrompt.bind(session);
		const restoreSpy = spyOn(session, "applyPendingPrompt").mockImplementation(async reason => {
			if (reason === "stored prompt first request" && mock.calls.length > 0) {
				resumeReached.resolve();
				await releaseResume.promise;
			}
			await applyPendingPrompt(reason);
		});
		try {
			await session.sendCustomMessage(card("EXTENSION_TURN"), { triggerTurn: true });
			await resumeReached.promise;
			expect(agentEnds).toEqual([false]);

			// An editor-restoring Esc takes the steer back: nothing is left for the resume to run.
			session.clearQueue({ forInterrupt: true });
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			releaseResume.resolve();
			await aborted;
			await settle(session);
		} finally {
			releaseResume.resolve();
			restoreSpy.mockRestore();
		}

		expect(mock.calls).toHaveLength(1);
		expect(agentEnds).toEqual([false, true]);
	});

	it("starts no turn for a triggerTurn aside sent after disposal began", async () => {
		const { session, mock, agentEnds } = await createHarness();
		session.beginDispose();
		const sent = await session.sendCustomMessage(card("CARD_AFTER_DISPOSE"), {
			deliverAs: "aside",
			triggerTurn: true,
		});
		await session.dispose();

		expect(sent).toBe(false);
		expect(mock.calls).toHaveLength(0);
		expect(agentEnds).toEqual([]);
	});

	it("gives a triggerTurn aside sent just before disposal began its one turn", async () => {
		const { session, mock, agentEnds } = await createHarness();
		const sending = session.sendCustomMessage(card("CARD_BEFORE_DISPOSE"), { deliverAs: "aside", triggerTurn: true });
		session.beginDispose();
		expect(await sending).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("CARD_BEFORE_DISPOSE");
		expect(agentEnds).toEqual([true]);
	});

	it("drops a prompt made after disposal began, with no turn", async () => {
		const { session, mock, agentEnds } = await createHarness();
		session.beginDispose();
		const refused = await session.prompt("PROMPT_AFTER_DISPOSE", { throwOnDrop: true }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await session.dispose();

		expect(mock.calls).toHaveLength(0);
		expect(agentEnds).toEqual([]);
		expect(refused).toBeInstanceOf(PromptDroppedError);
	});

	it("finishes a prompt admitted just before disposal began", async () => {
		const { session, mock, agentEnds } = await createHarness();
		const prompting = session.prompt("PROMPT_BEFORE_DISPOSE", { throwOnDrop: true });
		session.beginDispose();
		expect(await prompting).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("PROMPT_BEFORE_DISPOSE");
		expect(agentEnds).toEqual([true]);
	});

	it("drops a custom prompt made after disposal began, with no turn", async () => {
		const { session, mock, agentEnds } = await createHarness();
		session.beginDispose();
		const refused = await session.promptCustomMessage(card("CUSTOM_AFTER_DISPOSE"), { throwOnDrop: true }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await session.dispose();

		expect(mock.calls).toHaveLength(0);
		expect(agentEnds).toEqual([]);
		expect(refused).toBeInstanceOf(PromptDroppedError);
	});

	it("finishes a custom prompt admitted just before disposal began", async () => {
		const { session, mock, agentEnds } = await createHarness();
		const prompting = session.promptCustomMessage(card("CUSTOM_BEFORE_DISPOSE"), { throwOnDrop: true });
		session.beginDispose();
		expect(await prompting).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("CUSTOM_BEFORE_DISPOSE");
		expect(agentEnds).toEqual([true]);
	});

	/** Runs `onFirst` inside the first preparation's stored-prompt step of the next turn this session prepares. */
	function interruptFirstPreparation(target: AgentSession, onFirst: () => void): () => void {
		const applyPendingPrompt = target.applyPendingPrompt.bind(target);
		let fired = false;
		const spy = spyOn(target, "applyPendingPrompt").mockImplementation(async reason => {
			if (!fired && reason === "stored prompt first request") {
				fired = true;
				onFirst();
			}
			await applyPendingPrompt(reason);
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
			const { session, mock, agentEnds } = await createHarness();
			const restore = interruptFirstPreparation(session, () => session.beginDispose());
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
				expect(agentEnds).toEqual([true]);
			} else {
				expect(mock.calls).toHaveLength(0);
				expect(agentEnds).toEqual([]);
			}
		});
	}

	it("starts no turn for a triggerTurn aside whose first preparation an Esc stops while disposal begins in it", async () => {
		const { session, mock } = await createHarness();
		let aborting: Promise<unknown> | undefined;
		const restore = interruptFirstPreparation(session, () => {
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

	it("gives a triggerTurn aside that waits out a history replacement its turn", async () => {
		const { session, mock, agentEnds } = await createHarness();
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
		expect(agentEnds).toEqual([true]);
	});

	it("keeps the turn of a triggerTurn aside an Esc meets while it waits out a history replacement", async () => {
		const { session, mock, agentEnds } = await createHarness();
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
		expect(agentEnds).toEqual([true]);
	});
});
