import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { Agent, AgentBusyError, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	cfgCompactionAutoContinue,
	cfgCompactionDropUseless,
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionReserveTokens,
	cfgCompactionSupersedeReads,
	cfgCompactionThresholdPercent,
	cfgCompactionThresholdTokens,
	cfgContextPromotionEnabled,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import {
	cfgFeaturesUnexpectedStopDetection,
	cfgRetryBaseDelayMs,
	cfgRetryEnabled,
	cfgRetryFallbackChains,
	cfgRetryMaxDelayMs,
	cfgRetryMaxRetries,
	cfgRetryModelFallback,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import * as unexpectedStopClassifier from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as artifacts from "@oh-my-pi/pi-coding-agent/session/artifacts";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { tagOf } from "./fixtures/queued-withdrawal";
import { activateTodoTool, createAssistantMessage, sessionContextTokens } from "./helpers/agent-session-setup";
import { drive, flush as flushEventLoop, until } from "./helpers/fake-clock";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

/** Parks a prompt inside its awaited `before_agent_start` hook. */
type AgentStartGate = { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };

/** Knobs the fixture extension reads on every call; reset before each test. */
interface FixtureHooks {
	signals: string[];
	/** Parks `session_before_compact` until it resolves. */
	compactGate?: Promise<void>;
	/** Makes `session_before_compact` veto the compaction. */
	compactCancel?: boolean;
	agentStartGate?: AgentStartGate;
	/** `/park` runs `parkAction` synchronously, then awaits `parkGate`. */
	parkGate?: Promise<void>;
	parkAction?: () => void;
}
let hooks: FixtureHooks = { signals: [] };

/** A turn handed to the mocked `agent.prompt`. */
type Dispatched = { role: string; synthetic?: boolean; customType?: string; attribution?: string };

/** One label per dispatched turn: "resume" for the synthetic auto-continue nudge, else its custom type or "user". */
function turnKinds(prompted: Dispatched[][]): string[] {
	return prompted.map(turn => {
		if (turn.some(message => message.synthetic)) {
			return turn.some(message => message.role === "developer" && message.synthetic) ? "resume" : "synthetic";
		}
		return turn.find(message => message.customType)?.customType ?? (turn.some(m => m.role === "user") ? "user" : "");
	});
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
/** Billed at 91k context tokens: over the 76384-token threshold the goal tests pin. */
const OVER_THRESHOLD = { input: 5000, output: 1000, cacheRead: 85000 };
/** Billed at 191k of the pinned 200k/64k window: over the default percent threshold. */
const NEAR_FULL = { input: 190_000, output: 1000 };

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	{ input = 0, output = 0, cacheRead = 0 } = {},
	timestamp = Date.now(),
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason,
		usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: ZERO_COST },
		timestamp,
	};
}

const text = (value: string) => [{ type: "text" as const, text: value }];

const textOf = (message: AgentMessage): string =>
	"content" in message
		? typeof message.content === "string"
			? message.content
			: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("")
		: "";

const sendNudge = (session: AgentSession): Promise<boolean> =>
	session.sendCustomMessage(
		{ customType: "extension-nudge", content: "act on the nudge", display: false },
		{ triggerTurn: true },
	);

const deliverPing = (session: AgentSession): Promise<unknown> =>
	session.deliverIrcMessage({ id: "m1", from: "peer", to: MAIN_AGENT_ID, body: "ping", ts: Date.now() });

const queueLaunchCompletion = (session: AgentSession): Promise<void> => {
	const owner = session.sessionManager.getSessionId();
	return session.queueLaunchCompletion({
		ev: "completed",
		completionId: "idle-completion",
		owner,
		unit: {
			id: "daemon-id",
			kind: "proc",
			scope: { kind: "session", id: owner },
			key: "worker",
			label: "worker",
			generation: "1",
			state: "exited",
			pids: [],
			createdAt: 1,
			startedAt: 1,
			exitedAt: 2,
			exitCode: 0,
			restartCount: 0,
			outputBytes: 0,
			owner,
			leases: 0,
			policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" },
			supervised: true,
		},
	});
};

async function waitForSignal(signal: string): Promise<void> {
	while (!hooks.signals.includes(signal)) await Promise.resolve();
}

/** An idle compaction parked inside its `session_before_compact` hook. */
interface HeldCompaction {
	order: string[];
	/** Per model request: whether the agent context already held the compaction summary. */
	compactedAtRequest: boolean[];
	/** Per model request: the last user message's text and image count. */
	requests: { text: string; images: number }[];
	/** `aborted` of each `auto_compaction_end`, in order. */
	ends: boolean[];
	/** Let the hook return without waiting for the pass to end. */
	release(): void;
	/** Let the hook return and wait for the compaction pass to end. */
	finish(): Promise<void>;
}

/**
 * Regression test: auto-compaction completion should resume the agent loop when
 * there are queued agent-level messages (follow-up/steering/custom).
 */
describe("AgentSession auto-compaction queue resume", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let useSummaryMethod: boolean;
	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-auto-compaction-queue-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("mock", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	beforeEach(async () => {
		vi.useFakeTimers();
		hooks = { signals: [] };
		useSummaryMethod = false;
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", async event => {
					hooks.signals.push("before_compact:enter");
					if (hooks.compactGate) await hooks.compactGate;
					if (hooks.compactCancel) return { cancel: true };
					if (useSummaryMethod) return undefined;
					const { firstKeptEntryId, tokensBefore } = event.preparation;
					return {
						compaction: {
							summary: "compacted",
							shortSummary: undefined,
							firstKeptEntryId,
							tokensBefore,
							details: {},
						},
					};
				});
				pi.on("before_agent_start", async () => {
					const gate = hooks.agentStartGate;
					if (!gate) return;
					gate.entered.resolve();
					await gate.release.promise;
				});
				pi.on("auto_compaction_start", event => {
					hooks.signals.push(`compaction:start:${event.reason}`);
				});
				pi.on("auto_compaction_end", event => {
					hooks.signals.push(`compaction:end:${event.aborted ? "aborted" : "ok"}`);
				});
				// Returns nothing, so the summary request is the same as with no handler.
				pi.on("session.compacting", () => {
					hooks.signals.push("session.compacting");
					return undefined;
				});
				pi.on("todo_reminder", event => {
					hooks.signals.push(`todo:${event.attempt}/${event.maxAttempts}`);
				});
				// Handled entirely inside prompt(); starts no agent turn.
				pi.registerCommand("noop", {
					handler: async () => {
						hooks.signals.push("command:noop");
					},
				});
				// A local command that keeps working after a manual compaction released it.
				pi.registerCommand("park", {
					handler: async () => {
						hooks.parkAction?.();
						if (hooks.parkGate) await hooks.parkGate;
						hooks.signals.push("command:park");
					},
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"compaction-short-circuit",
		);

		sessionManager = SessionManager.inMemory(tempDir.path());
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		// Pin the window and output reservation: the threshold/usage math below is
		// tuned to a 200k/64k context-full budget and must stay stable across
		// catalog regenerations.
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		// Seed a minimal session branch so prepareCompaction() returns a preparation.
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.autoContinue": false,
				"todo.reminders": true,
				"todo.remindersMax": 3,
			}),
			modelRegistry,
			extensionRunner,
		});
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			vi.useRealTimers();
			await Bun.sleep(0);
			vi.restoreAllMocks();
		}
	});
	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** Gives the branch a turn to summarize and syncs the agent context to it. */
	function seedCompactableBranch(): void {
		cfgCompactionKeepRecentTokens.set(session.settings, 1);
		sessionManager.appendMessage(assistant(text("previous answer"), "stop", { input: 1_000, output: 100 }));
		sessionManager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	}

	/**
	 * Manual-compaction fixture with auto-continue on. `interrupt` puts a turn in flight that compact()'s abort
	 * ends; `seed: false` leaves nothing to compact. Returns the turns dispatched to the mocked `agent.prompt`.
	 */
	function setupManualCompaction({ interrupt = true, seed = true } = {}): Dispatched[][] {
		cfgCompactionAutoContinue.override(session.settings, true);
		if (seed) seedCompactableBranch();
		else session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		if (interrupt) {
			session.agent.state.isStreaming = true;
			vi.spyOn(session, "abort").mockImplementation(async () => {
				session.agent.state.isStreaming = false;
			});
		}
		const prompted: Dispatched[][] = [];
		vi.spyOn(session.agent, "prompt").mockImplementation(async message => {
			prompted.push((Array.isArray(message) ? message : [message]) as Dispatched[]);
		});
		return prompted;
	}

	/** Starts compact() parked inside its awaited hook; the returned function releases it and awaits the pass. */
	async function parkManualCompaction(): Promise<() => Promise<void>> {
		const gate = Promise.withResolvers<void>();
		hooks.compactGate = gate.promise;
		const compacted = session.compact();
		await waitForSignal("before_compact:enter");
		return async () => {
			gate.resolve();
			await compacted;
		};
	}

	/** Holds the `/park` command pending until the returned function runs. */
	function holdParkCommand(): () => void {
		const gate = Promise.withResolvers<void>();
		hooks.parkGate = gate.promise;
		return () => gate.resolve();
	}

	const settleTurn = async (): Promise<void> => {
		await flushEventLoop();
		await session.waitForIdle();
		await flushEventLoop();
	};

	it("marks manual compaction active before abort teardown can yield", async () => {
		setupManualCompaction({ interrupt: false });
		let compactingDuringAbort: boolean | undefined;
		vi.spyOn(session, "abort").mockImplementation(async () => {
			compactingDuringAbort = session.isCompacting;
			await scheduler.yield();
		});
		await session.compact();
		expect(compactingDuringAbort).toBe(true);
	});

	it("resumes a message queued during manual compaction once it completes (#5800)", async () => {
		// Manual /compact disconnects the agent listener before `await abort()`, so the abort-finally
		// stranded-message drain is suppressed. Compaction preserves the agent queues, so a follow-up arriving
		// mid-compaction would hang until the next explicit prompt unless compact() re-drains after reconnecting.
		setupManualCompaction({ interrupt: false });
		const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			session.agent.clearAllQueues();
		});
		const finish = await parkManualCompaction();
		session.agent.followUp({ role: "user", content: "please respond after compaction", timestamp: Date.now() });
		expect(session.agent.hasQueuedMessages()).toBe(true);
		await finish();
		await session.waitForIdle();
		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it("resumes the turn a manual compaction interrupted, with one agent-attributed nudge", async () => {
		const prompted = setupManualCompaction();
		await session.compact();
		await session.waitForIdle();
		expect(turnKinds(prompted)).toEqual(["resume"]);
		const nudges = prompted[0].filter(message => message.role === "developer" && message.synthetic);
		expect(nudges.map(message => message.attribution)).toEqual(["agent"]);
	});

	it.each([
		{ name: "nothing was interrupted", interrupt: false, options: undefined },
		// Plan-mode "Approve and compact context" dispatches the execution turn itself after compaction.
		{ name: "suppressContinuation is set", interrupt: true, options: { suppressContinuation: true } },
	])("does not resume when $name", async ({ interrupt, options }) => {
		const prompted = setupManualCompaction({ interrupt });
		await session.compact(undefined, options);
		await session.waitForIdle();
		expect(prompted).toEqual([]);
	});

	it("does not resume when compaction lands while a prompt is still in setup", async () => {
		// The session reports busy while the agent owns no turn; the compaction abort drops that prompt, and a
		// "resume" would run the model on the previous transcript with the user's input never sent.
		const prompted = setupManualCompaction({ interrupt: false });
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const gate: AgentStartGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
		hooks.agentStartGate = gate;
		const pending = session.prompt("new request");
		await gate.entered.promise;
		expect([session.isStreaming, session.agent.state.isStreaming]).toEqual([true, false]);
		const compacted = session.compact();
		gate.release.resolve();
		await compacted;
		await pending;
		expect(dropped).toEqual(["new request"]);
		await session.waitForIdle();
		expect(prompted).toEqual([]);
	});

	it.each([
		{ name: "a prompt supersedes the resume", inputs: ["redirect"], kinds: ["user"] },
		// A local command starts no turn, so it must not swallow the resume.
		{ name: "a local command hands the resume back", inputs: ["/noop"], kinds: ["resume"] },
		// The command releases first; the still-parked prompt keeps the resume withheld.
		{
			name: "a prompt parked behind a local command still drops the resume",
			inputs: ["/noop", "redirect"],
			kinds: ["user"],
		},
	])("when input parks on a manual compaction, $name", async ({ inputs, kinds }) => {
		const prompted = setupManualCompaction();
		const finish = await parkManualCompaction();
		const results = inputs.map(input => session.prompt(input));
		await finish();
		expect(await Promise.all(results)).toEqual(inputs.map(input => !input.startsWith("/")));
		await session.waitForIdle();
		expect(turnKinds(prompted)).toEqual([...kinds]);
	});

	it.each([false, true])(
		"parks a custom prompt submitted during the compaction (real turn claims the session: %p)",
		async realTurn => {
			// Skill invocations and collab peer prompts wait on the cleanup barrier like prompt(). Once dispatched they
			// take the session from the resume; refused busy by a real turn, that refusal must still record the claim.
			const prompted = setupManualCompaction();
			const finish = await parkManualCompaction();
			const peerPrompt = session.promptCustomMessage({
				customType: "collab-prompt",
				content: "peer redirect",
				display: true,
				attribution: "user",
			});
			await Promise.resolve();
			expect(prompted).toEqual([]);
			if (realTurn) session.agent.state.isStreaming = true;
			await finish();
			if (realTurn) {
				await expect(peerPrompt).rejects.toThrow(AgentBusyError);
				session.agent.state.isStreaming = false;
			} else {
				expect(await peerPrompt).toBe(true);
			}
			await session.waitForIdle();
			expect(turnKinds(prompted)).toEqual(realTurn ? [] : ["collab-prompt"]);
		},
	);

	it("keeps the resume when a parked prompt is refused only because another prompt is in setup", async () => {
		// The first parked prompt enters setup (session busy, agent idle), so the second is refused with
		// AgentBusyError — a refusal that claims nothing. The first then fails in agent.prompt: no turn either.
		const prompted = setupManualCompaction();
		vi.spyOn(session.agent, "prompt").mockImplementationOnce(async () => {
			throw new Error("provider rejected the request");
		});
		const startGate: AgentStartGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
		hooks.agentStartGate = startGate;
		const finish = await parkManualCompaction();
		const settle = (prompt: Promise<boolean>) =>
			prompt.then(
				() => undefined,
				(error: unknown) => error,
			);
		const first = settle(session.prompt("first"));
		const second = settle(session.prompt("second"));
		await finish();
		await startGate.entered.promise;
		expect([session.isStreaming, session.agent.state.isStreaming]).toEqual([true, false]);
		expect(await second).toBeInstanceOf(AgentBusyError);
		startGate.release.resolve();
		expect(await first).toEqual(new Error("provider rejected the request"));
		await session.waitForIdle();
		expect(turnKinds(prompted)).toEqual(["resume"]);
	});

	it("resumes the interrupted turn when there was nothing to compact", async () => {
		const prompted = setupManualCompaction({ seed: false });
		await expect(session.compact()).rejects.toThrow("Nothing to compact");
		await session.waitForIdle();
		expect(turnKinds(prompted)).toEqual(["resume"]);
	});

	it("does not resume when a session_before_compact hook vetoes the compaction", async () => {
		const prompted = setupManualCompaction();
		hooks.compactCancel = true;
		await expect(session.compact()).rejects.toBeInstanceOf(CompactionCancelledError);
		await session.waitForIdle();
		expect(prompted).toEqual([]);
	});

	it.each([
		{ name: "a plain second pass carries it", veto: false, options: undefined, kinds: ["resume"] },
		// The inherited resume was earned by the first pass.
		{ name: "a vetoed second pass keeps it", veto: true, options: undefined, kinds: ["resume"] },
		// A suppressContinuation takeover owns whatever turn follows; on cancel it dispatches nothing.
		{
			name: "a vetoed suppressContinuation pass drops it",
			veto: true,
			options: { suppressContinuation: true },
			kinds: [],
		},
	])(
		"when a parked command withholds the resume across a second manual compaction, $name",
		async ({ veto, options, kinds }) => {
			const prompted = setupManualCompaction();
			const releasePark = holdParkCommand();
			const finish = await parkManualCompaction();
			const command = session.prompt("/park");
			await finish();
			await session.waitForIdle();
			expect(prompted).toEqual([]);
			hooks.compactGate = undefined;
			if (veto) {
				// Give the second pass something to compact so it reaches the hook, then veto it there.
				sessionManager.appendMessage(assistant(text("next answer"), "stop", { input: 1_000, output: 100 }));
				hooks.compactCancel = true;
				await expect(session.compact(undefined, options)).rejects.toBeInstanceOf(CompactionCancelledError);
			} else {
				// Interrupts nothing itself; the branch already ends in a compaction entry, so it may reject.
				await session.compact().catch(() => undefined);
			}
			await session.waitForIdle();
			expect(prompted).toEqual([]);
			releasePark();
			expect(await command).toBe(false);
			await session.waitForIdle();
			expect(hooks.signals).toContain("command:park");
			expect(turnKinds(prompted)).toEqual([...kinds]);
		},
	);

	it("drops the resume when a prompt arriving after the cleanup starts a turn while a parked command settles", async () => {
		const prompted = setupManualCompaction();
		const releasePark = holdParkCommand();
		const finish = await parkManualCompaction();
		const command = session.prompt("/park");
		await finish();
		await session.prompt("later");
		releasePark();
		expect(await command).toBe(false);
		await session.waitForIdle();
		expect(turnKinds(prompted)).toEqual(["user"]);
	});

	it("lets a turn an extension triggers from a parked command replace the resume", async () => {
		// The fire-and-forget send is still in setup when the command returns; it must claim the session first.
		const prompted = setupManualCompaction();
		let sent: Promise<boolean> | undefined;
		hooks.parkAction = () => {
			sent = session.sendCustomMessage(
				{ customType: "extension-directive", content: "carry on with the new plan", display: false },
				{ triggerTurn: true },
			);
		};
		const finish = await parkManualCompaction();
		const command = session.prompt("/park");
		await finish();
		expect(await command).toBe(false);
		expect(await sent).toBe(true);
		await session.waitForIdle();
		expect(turnKinds(prompted)).toEqual(["extension-directive"]);
	});

	/**
	 * Parks an idle compaction inside its hook over a two-turn branch, recording every model request. With
	 * `interruptedTail`, the branch ends in an aborted reply that a manual retry can replay.
	 */
	async function holdIdleCompaction(interruptedTail = false): Promise<HeldCompaction> {
		vi.useRealTimers();
		// The idle flush's 1 ms delay resolves at once, so a wrongly admitted turn starts within one event-loop yield.
		mockSchedulerWaitWithClock();
		seedCompactableBranch();
		if (interruptedTail) {
			sessionManager.appendMessage(assistant(text("Interrupted reply"), "aborted", { input: 1000, output: 50 }));
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		}
		const mock = createMockModel({ handler: { content: ["next answer"] } });
		const compactedAtRequest: boolean[] = [];
		const requests: { text: string; images: number }[] = [];
		session.agent.streamFn = (model, context, options) => {
			compactedAtRequest.push(session.agent.state.messages.some(message => message.role === "compactionSummary"));
			const content = context.messages.findLast(message => message.role === "user")?.content ?? "";
			requests.push(
				typeof content === "string"
					? { text: content, images: 0 }
					: {
							text: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n"),
							images: content.filter(part => part.type === "image").length,
						},
			);
			return mock.stream(model, context, options);
		};
		session.agent.getApiKey = () => "test-key";

		const gate = Promise.withResolvers<void>();
		hooks.compactGate = gate.promise;
		const entered = Promise.withResolvers<void>();
		const order: string[] = [];
		const ends: boolean[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") entered.resolve();
			if (event.type === "auto_compaction_end") {
				order.push("compaction ended");
				ends.push(event.aborted);
			}
			if (event.type === "agent_start") order.push("agent_start");
		});
		const compacted = session.runIdleCompaction();
		await entered.promise;
		const finish = async (): Promise<void> => {
			gate.resolve();
			await compacted;
		};
		return { order, compactedAtRequest, requests, ends, release: () => gate.resolve(), finish };
	}

	/** Compaction entries on the branch: a pass that foreground work ended writes none. */
	const compactions = (): number =>
		session.sessionManager.getBranch().filter(entry => entry.type === "compaction").length;

	/** Runs `action` and waits for it to settle while idle compaction holds, then lets the pass end. */
	async function settleWhileHeld(held: HeldCompaction, action: () => Promise<unknown>): Promise<void> {
		let settled = false;
		const running = action().then(() => {
			settled = true;
		});
		try {
			await until(() => settled, "the action to settle while idle compaction holds");
		} finally {
			await held.finish();
			await running;
		}
	}

	// An idle pass holds back no foreground work: each of these ends it at once (it writes nothing, and its end is
	// announced as aborted), and the turn runs on the context the pass would have summarized.
	it("ends idle compaction when text and image input arrives, and runs that input at once", async () => {
		// Normalize immediately so native image I/O cannot delay the prompt.
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => images);
		const held = await holdIdleCompaction();
		try {
			const prompted = session.prompt("during idle compaction", {
				onPromptAdmitted: () => held.order.push("prompt admitted"),
				images: [
					{
						type: "image",
						mimeType: "image/png",
						data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
					},
				],
			});
			// The pass stays parked in its hook: the prompt must not wait for it.
			await until(() => held.order.includes("agent_start"), "the prompt to start its turn while the pass is parked");
			await prompted;
			await settleTurn();
		} finally {
			await held.finish();
		}
		expect(held.requests).toEqual([{ text: "during idle compaction", images: 1 }]);
		expect(held.compactedAtRequest).toEqual([false]);
		expect(held.order).toEqual(["compaction ended", "prompt admitted", "agent_start"]);
		expect(held.ends).toEqual([true]);
		expect(compactions()).toBe(0);
	});

	// Paths that start a turn from idle without passing prompt()'s admission barrier.
	const idleTurnStarters: Array<[name: string, start: (session: AgentSession) => Promise<unknown>]> = [
		["a turn-triggering custom message", sendNudge],
		[
			"an idle aside",
			session =>
				session.sendCustomMessage(
					{ customType: "extension-aside", content: "note this", display: false },
					{ deliverAs: "aside" },
				),
		],
		["an IRC wake", deliverPing],
		["a launch completion", queueLaunchCompletion],
	];

	for (const [name, start] of idleTurnStarters) {
		it(`ends idle compaction when ${name} arrives, and runs one turn at once`, async () => {
			const held = await holdIdleCompaction();
			try {
				const started = start(session);
				await until(() => held.order.includes("agent_start"), `${name} to start its turn while the pass is parked`);
				await started;
				await settleTurn();
			} finally {
				await held.finish();
			}
			expect(held.order).toEqual(["compaction ended", "agent_start"]);
			expect(held.compactedAtRequest).toEqual([false]);
			expect(held.ends).toEqual([true]);
			expect(compactions()).toBe(0);
		});
	}

	it("starts custom messages and a prompt sent during idle compaction in the order they arrived", async () => {
		const held = await holdIdleCompaction();
		try {
			const sends = ["first", "second"].map(name =>
				session.sendCustomMessage(
					{ customType: `nudge-${name}`, content: `nudge ${name}`, display: false },
					{ triggerTurn: true },
				),
			);
			const prompted = session.prompt("typed third", { streamingBehavior: "followUp" });
			await Promise.all([...sends, prompted]);
			await settleTurn();
		} finally {
			await held.finish();
		}
		const arrived = session.agent.state.messages.flatMap(message =>
			message.role === "custom" && message.customType.startsWith("nudge-")
				? [message.customType]
				: message.role === "user" && textOf(message) === "typed third"
					? ["prompt"]
					: [],
		);
		expect(arrived).toEqual(["nudge-first", "nudge-second", "prompt"]);
		expect(held.ends).toEqual([true]);
		expect(compactions()).toBe(0);
	});

	const customCount = (customType: string): number =>
		session.agent.state.messages.filter(message => message.role === "custom" && message.customType === customType)
			.length;

	// Each delivery with the custom type its message carries into the context.
	const deliveries: Array<[name: string, customType: string, start: (session: AgentSession) => Promise<unknown>]> = [
		["a turn-triggering custom message", "extension-nudge", sendNudge],
		[
			"an idle aside",
			"extension-aside",
			session =>
				session.sendCustomMessage(
					{ customType: "extension-aside", content: "note this", display: false },
					{ deliverAs: "aside" },
				),
		],
		["an IRC wake", "irc:incoming", deliverPing],
		["a launch completion", LAUNCH_COMPLETION_MESSAGE_TYPE, queueLaunchCompletion],
	];
	// `kept`: copies of the delivery's message left in the context afterwards; disposal leaves no context to read.
	const followers: Array<[name: string, follow: (session: AgentSession) => Promise<unknown>, kept?: number]> = [
		["a new session", session => session.newSession(), 0],
		["an abort", session => session.abort(), 1],
		["/clear", session => session.resetSessionContext(), 0],
		["disposal", session => session.dispose()],
	];
	// A delivery that ended the pass has run its turn: a session change, an abort, /clear or disposal after it must
	// neither run it again nor carry it into the context that replaced its own.
	for (const [name, customType, start] of deliveries) {
		for (const [follower, follow, kept] of followers) {
			it(`runs ${name} that ended idle compaction once, and ${follower} after it neither repeats nor carries it`, async () => {
				const held = await holdIdleCompaction();
				try {
					const started = start(session).catch(() => undefined);
					await until(() => held.requests.length > 0, `${name} to reach the model while the pass is parked`);
					await follow(session);
					await started;
					await settleTurn();
				} finally {
					await held.finish();
				}
				await settleTurn();
				expect(held.requests).toHaveLength(1);
				expect(held.ends).toEqual([true]);
				expect(compactions()).toBe(0);
				if (kept !== undefined) expect(customCount(customType)).toBe(kept);
			});
		}
	}

	// A message that ended the pass can still be loading its images when a session change, /clear or an abort comes.
	// The change drops it with the context it was sent to, and the abort keeps it without a turn, as when it waited.
	it.each([
		["a new session", (session: AgentSession) => session.newSession(), 0],
		["/clear", (session: AgentSession) => session.resetSessionContext(), 0],
		["an abort", (session: AgentSession) => session.abort(), 1],
	] as const)(
		"starts no turn for a custom message whose images were still loading when %s came",
		async (_name, follow, kept) => {
			const loading = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
				entered.resolve();
				await loading.promise;
				return images;
			});
			const held = await holdIdleCompaction();
			try {
				const sent = session.sendCustomMessage(
					{
						customType: "extension-image",
						content: [
							{ type: "text", text: "see this" },
							{
								type: "image",
								mimeType: "image/png",
								data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
							},
						],
						display: false,
					},
					{ triggerTurn: true },
				);
				await entered.promise;
				await follow(session);
				loading.resolve();
				expect(await sent).toBe(false);
				await settleTurn();
			} finally {
				loading.resolve();
				await held.finish();
			}
			expect(held.requests).toEqual([]);
			expect(held.ends).toEqual([true]);
			expect(customCount("extension-image")).toBe(kept);
		},
	);

	it("ends idle compaction when a manual retry rewrites the interrupted turn, before its continuation runs", async () => {
		const held = await holdIdleCompaction(true);
		await waitForSignal("before_compact:enter");
		// Hold the retry's continuation (its 1 ms scheduled wait): the retry has rewritten the turn, nothing has started.
		const continuation = Promise.withResolvers<void>();
		vi.spyOn(scheduler, "wait").mockImplementation(async ms => {
			if (ms === 1) await continuation.promise;
		});
		try {
			expect(await session.retry()).toBe(true);
			expect(held.requests).toEqual([]);
			await held.finish();
			expect(held.ends).toEqual([true]);
			expect(compactions()).toBe(0);
		} finally {
			continuation.resolve();
			await held.finish();
			await settleTurn();
		}
	});

	/** The spend entries compaction requests journaled. */
	const compactionSpend = (): number =>
		sessionManager
			.getEntries()
			.filter(entry => entry.type === "model_usage" && entry.purpose.startsWith("compaction:")).length;

	// An idle pass that announced its end writes nothing after it: not the summary, and not the spend of a reply that
	// lands later. Without the abort, the same pass journals the spend and commits.
	it.each([
		["an abort", true],
		["no abort", false],
	] as const)("journals an idle summary's spend only while the pass holds its lease (%s)", async (_name, abort) => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		useSummaryMethod = true;
		const requested = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "compact").mockImplementation(
			async (preparation, _model, _keys, _custom, _signal, options) => {
				requested.resolve();
				await reply.promise;
				// The provider's reply, as the request reports it: its spend goes to the journal.
				options?.onRemoteUsage?.(assistant(text("Saved history summary"), "stop", { input: 1000, output: 10 }));
				return {
					summary: "Saved history summary",
					shortSummary: undefined,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			},
		);
		const held = await holdIdleCompaction();
		try {
			held.release();
			await requested.promise;
			if (abort) {
				await session.abort();
				await until(() => held.ends.length > 0, "the aborted end before the reply lands");
			}
			reply.resolve();
			await held.finish();
		} finally {
			reply.resolve();
			await held.finish();
		}
		expect(held.ends).toEqual([abort]);
		expect(compactionSpend()).toBe(abort ? 0 : 1);
		expect(compactions()).toBe(abort ? 0 : 1);
	});

	// A shake cancelled after it wrote its recovery artifact publishes no patch, so it keeps no artifact either.
	it.each([
		["an abort", true],
		["no abort", false],
	] as const)(
		"keeps an idle shake's recovery artifact only with the patch that cites it (%s)",
		async (_name, abort) => {
			vi.useRealTimers();
			cfgCompactionMethodOrder.override(session.settings, ["shake"]);
			const fenced = ["```", "old history detail ".repeat(8000), "```"].join("\n");
			sessionManager.appendMessage(assistant(text(fenced), "stop", { input: 1000, output: 4000 }));
			sessionManager.appendMessage({
				role: "user",
				content: "recent history detail ".repeat(10000),
				timestamp: Date.now(),
			});
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			const writing = Promise.withResolvers<string>();
			const written = Promise.withResolvers<void>();
			const writeArtifact = artifacts.writeArtifact;
			vi.spyOn(artifacts, "writeArtifact").mockImplementation(async (file, content) => {
				const bytes = await writeArtifact(file, content);
				writing.resolve(file);
				await written.promise;
				return bytes;
			});
			const patch = vi.spyOn(sessionManager, "patchEntries");
			const ends: boolean[] = [];
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") ends.push(event.aborted);
			});
			const pass = session.runIdleCompaction();
			let file: string;
			try {
				file = await withTimeout(writing.promise, 6000, "the shake never wrote its artifact");
				if (abort) {
					session.abortCompaction();
					await until(() => ends.length > 0, "the aborted end before the write returns");
				}
			} finally {
				written.resolve();
				await pass;
			}
			expect(ends).toEqual([abort]);
			expect(patch).toHaveBeenCalledTimes(abort ? 0 : 1);
			expect(await Bun.file(file).exists()).toBe(!abort);
		},
	);

	// After an idle pass announced its end, no extension hook sees it: a `session_before_compact` handler that returns
	// late leads to no `session.compacting` call. Without the abort, the same pass calls it once.
	it.each([
		["an abort", true],
		["no abort", false],
	] as const)("calls session.compacting for an idle pass only while it holds its lease (%s)", async (_name, abort) => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		useSummaryMethod = true;
		const summarize = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "Saved history summary",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const held = await holdIdleCompaction();
		try {
			await waitForSignal("before_compact:enter");
			if (abort) {
				session.abortCompaction();
				await until(() => held.ends.length > 0, "the aborted end before the hook returns");
			}
		} finally {
			await held.finish();
		}
		expect(held.ends).toEqual([abort]);
		expect(hooks.signals.filter(signal => signal === "session.compacting")).toHaveLength(abort ? 0 : 1);
		expect(summarize).toHaveBeenCalledTimes(abort ? 0 : 1);
		expect(compactions()).toBe(abort ? 0 : 1);
	});

	it.each([
		["an IRC wake", "irc:incoming", deliverPing],
		["a launch completion", LAUNCH_COMPLETION_MESSAGE_TYPE, queueLaunchCompletion],
	] as const)(
		"delivers %s and input typed during idle compaction once each, in the order they arrived",
		async (_name, customType, start) => {
			const held = await holdIdleCompaction();
			try {
				const started = start(session);
				const prompted = session.prompt("typed meanwhile", { streamingBehavior: "followUp" });
				await Promise.all([started, prompted]);
				await settleTurn();
			} finally {
				await held.finish();
			}
			const delivered = session.agent.state.messages.flatMap(message =>
				message.role === "custom" && message.customType === customType
					? ["delivery"]
					: message.role === "user" && textOf(message) === "typed meanwhile"
						? ["prompt"]
						: [],
			);
			expect(delivered).toEqual(["delivery", "prompt"]);
			expect(session.ircWakesPending).toBe(false);
			expect(held.ends).toEqual([true]);
			expect(compactions()).toBe(0);
		},
	);

	it("appends a custom message that starts no turn without waiting for idle compaction", async () => {
		const held = await holdIdleCompaction();
		let started: boolean | undefined;
		await settleWhileHeld(held, async () => {
			started = await session.sendCustomMessage({ customType: "extension-note", content: "noted", display: false });
		});
		expect(started).toBe(false);
		expect(held.order).toEqual(["compaction ended"]);
	});

	it("cancels an in-flight auto-compaction when manual compact startup aborts", async () => {
		seedCompactableBranch();
		// Park the auto pass inside its hook so its abort controller stays installed across the abort below.
		const gate = Promise.withResolvers<void>();
		hooks.compactGate = gate.promise;
		const appendCompactionSpy = vi.spyOn(sessionManager, "appendCompaction");
		const autoAborted = Promise.withResolvers<boolean>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") autoAborted.resolve(event.aborted);
		});
		const autoPromise = session.runIdleCompaction();
		await waitForSignal("before_compact:enter");
		// Manual /compact startup performs exactly this abort; the auto signal is raised before abort's first await.
		const abortPromise = session.abort({ goalReason: "internal", preserveCompaction: true });
		gate.resolve();
		await abortPromise;
		await autoPromise;
		// The auto pass must not race the manual run and double-rewrite session history.
		expect(await autoAborted.promise).toBe(true);
		expect(appendCompactionSpy).not.toHaveBeenCalled();
	});

	function seedPrePromptThreshold(historyOwned: boolean): string {
		const filler = "A short sentence for the saved conversation. ".repeat(400);
		for (let turn = 0; turn < 4; turn++) {
			sessionManager.appendMessage({ role: "user", content: `${turn}: ${filler}`, timestamp: Date.now() });
			sessionManager.appendMessage(createAssistantMessage(`Answer ${turn}`));
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const prompt = "Please consider this new information. ".repeat(500);
		const pending: AgentMessage = { role: "user", content: prompt, timestamp: Date.now() };
		const stored = sessionContextTokens(session, session.messages);
		const withPrompt = sessionContextTokens(session, [...session.messages, pending]);
		const threshold = Math.floor(historyOwned ? 0.9 * stored : (stored + withPrompt) / 2);
		expect(withPrompt).toBeGreaterThan(threshold);
		expect(stored > threshold).toBe(historyOwned);
		cfgCompactionThresholdTokens.set(session.settings, threshold);
		cfgCompactionKeepRecentTokens.set(session.settings, 1);
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		cfgContextPromotionEnabled.set(session.settings, false);
		return prompt;
	}

	it.each([false, true])(
		"runs ordinary pre-prompt compaction for a tagged opener (history also over threshold: %s)",
		async historyOwned => {
			const prompt = seedPrePromptThreshold(historyOwned);
			const summarize = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "Saved history summary",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));
			const mainProvider = createMockModel({ provider: "anthropic", handler: { content: ["reply"] } });
			useSummaryMethod = true;
			session.agent.streamFn = mainProvider.stream;
			const gate = Promise.withResolvers<void>();
			hooks.compactGate = gate.promise;
			const tag = "bridge-msg-compact";
			const sending = drive(sendSessionUserInput(session, prompt, { tag }));
			try {
				await Promise.race([
					until(() => hooks.signals.includes("before_compact:enter"), "pre-prompt compaction hook"),
					sending.then(() => {
						throw new Error("Prompt finished before the compaction hook");
					}),
				]);
				expect(hooks.signals).toContain("compaction:start:threshold");
				expect(summarize).not.toHaveBeenCalled();
				expect(session.withdrawQueued([tag], { forInterrupt: true })).toEqual({ withdrawn: [], taken: [tag] });
			} finally {
				gate.resolve();
				await sending;
			}
			expect(await sending).toEqual({ handled: "prompt" });
			expect(summarize).toHaveBeenCalledTimes(1);
			expect(sessionManager.getEntries()).toContainEqual(
				expect.objectContaining({ type: "compaction", summary: expect.stringContaining("Saved history summary") }),
			);
			expect(hooks.signals).toContain("compaction:end:ok");
			expect(mainProvider.calls).toHaveLength(1);
			expect(session.messages.map(tagOf)).toContain(tag);
		},
	);

	function activateGoal(): void {
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "goal-threshold",
				objective: "continue until compacted",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
	}

	/** Lets queued continuations settle instead of running a real turn. */
	function stubContinue(): void {
		vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			session.agent.clearAllQueues();
		});
	}

	/** Active goal over a fixed 76384-token threshold with auto-continue on. */
	function setupGoalThreshold(): void {
		activateGoal();
		cfgCompactionThresholdTokens.set(session.settings, 76384);
		cfgCompactionThresholdPercent.set(session.settings, -1);
		cfgCompactionAutoContinue.set(session.settings, true);
		cfgContextPromotionEnabled.set(session.settings, false);
		stubContinue();
	}

	function emitTurn(...messages: AssistantMessage[]): void {
		for (const message of messages) session.agent.emitExternalEvent({ type: "message_end", message });
		session.agent.emitExternalEvent({ type: "agent_end", messages });
	}

	/** Emits a successful `yield` tool call billed near the full window, without ending the turn. */
	function emitYield(): AssistantMessage {
		const id = "call_goal_yield";
		const message = assistant(
			[{ type: "toolCall", id, name: "yield", arguments: { status: "progress" } }],
			"toolUse",
			NEAR_FULL,
		);
		session.agent.emitExternalEvent({ type: "message_end", message });
		session.agent.emitExternalEvent({
			type: "tool_execution_end",
			toolCallId: id,
			toolName: "yield",
			isError: false,
			result: { content: text("Yielded."), details: { status: "success" } },
		});
		return message;
	}

	function expectThresholdCompaction(): void {
		expect(hooks.signals).toContain("compaction:start:threshold");
		expect(hooks.signals.some(signal => signal.startsWith("compaction:end:"))).toBe(true);
	}

	it("runs threshold compaction for active goal turns that end with yield", async () => {
		activateGoal();
		const yielded = emitYield();
		session.agent.emitExternalEvent({ type: "agent_end", messages: [yielded] });
		await session.waitForIdle();
		expectThresholdCompaction();
	});

	it("runs active-goal threshold compaction after yield followed by a trailing empty stop", async () => {
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		activateGoal();
		const yielded = emitYield();
		const trailingEmptyStop = assistant([], "stop", { input: 191_000, output: 1 }, yielded.timestamp + 1);
		session.agent.emitExternalEvent({ type: "message_end", message: trailingEmptyStop });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [yielded, trailingEmptyStop] });
		await session.waitForIdle();
		expectThresholdCompaction();
		expect(
			debugSpy.mock.calls.some(
				([message, context]) =>
					message === "agent_end maintenance routing" &&
					context?.route === "post-yield-trailing-stop-active-goal-checkCompaction" &&
					context.successfulYield === true,
			),
		).toBe(true);
	});

	it("triggers threshold compaction in active goals even when per-turn pruning shaves the post-prune estimate below threshold (#3174)", async () => {
		// Pre-fix `#checkCompaction` subtracted per-turn prune savings from the threshold input, so with a fixed
		// 76384-token threshold it never fired while the billed prompt sat above 90k. One big `useless` result whose
		// suffix stays inside the 8k cache-warm window saves well over the ≥20k needed to drag 91k below 76384.
		const now = Date.now();
		sessionManager.appendMessage({
			role: "user",
			content: "Investigate every module of the project.",
			timestamp: now - 200,
		});
		const toolTurn = (id: string, name: string, path: string, result: string, timestamp: number, useless = false) => {
			sessionManager.appendMessage(
				assistant([{ type: "toolCall", id, name, arguments: { path } }], "toolUse", {}, timestamp),
			);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				content: text(result),
				isError: false,
				useless,
				timestamp: timestamp + 1,
			});
		};
		toolTurn("call-big-useless", "grep", "TODO", "match line\n".repeat(20000), now - 180, true);
		for (let i = 0; i < 4; i++)
			toolTurn(`call-small-${i}`, "read", `note-${i}.md`, `tiny note ${i}`, now - 160 + i * 2);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		activateGoal();
		stubContinue();
		cfgCompactionThresholdTokens.set(session.settings, 76384);
		cfgCompactionThresholdPercent.set(session.settings, -1);
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		cfgCompactionDropUseless.set(session.settings, true);
		cfgCompactionSupersedeReads.set(session.settings, true);
		cfgCompactionKeepRecentTokens.set(session.settings, 10000);
		cfgCompactionReserveTokens.set(session.settings, 16384);
		emitTurn(assistant(text("Investigated module-7; continuing."), "stop", OVER_THRESHOLD, now));
		await session.waitForIdle();
		expectThresholdCompaction();
	});

	it("runs active-goal threshold compaction before unexpected-stop retry continuation", async () => {
		setupGoalThreshold();
		cfgFeaturesUnexpectedStopDetection.set(session.settings, "smart");
		const judgeModel = createMockModel();
		const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind =>
			kind === "all" ? [judgeModel] : getAvailable(kind),
		);
		session.settings.setModelRole("judge", `${judgeModel.provider}/${judgeModel.id}`);
		cfgRetryFallbackChains.set(session.settings, { judge: [] });
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(true);
		emitTurn(assistant(text("I should continue investigating another module."), "stop", OVER_THRESHOLD));
		await session.waitForIdle();
		expect(hooks.signals).toContain("compaction:start:threshold");
	});

	it("settles a successful retry before active-goal compaction continuation starts", async () => {
		// A retry can succeed with a stop already over the threshold; that message must close the retry
		// lifecycle before agent_end routes into compaction, or prompt/idle gates stay blocked.
		vi.useRealTimers();
		setupGoalThreshold();
		cfgRetryEnabled.set(session.settings, true);
		cfgRetryBaseDelayMs.set(session.settings, 5);
		cfgRetryMaxDelayMs.set(session.settings, 5_000);
		cfgRetryMaxRetries.set(session.settings, 1);
		cfgRetryModelFallback.set(session.settings, false);
		mockSchedulerWaitWithClock();
		const retryStarted = Promise.withResolvers<void>();
		const retryEnded = Promise.withResolvers<void>();
		const compactionDone = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarted.resolve();
			if (event.type === "auto_retry_end") retryEnded.resolve();
			if (event.type === "auto_compaction_end") compactionDone.resolve();
		});

		// Thinking-only partial: a committed visible text block would make the failed turn replay-unsafe.
		const retryableError: AssistantMessage = {
			...assistant([{ type: "thinking", thinking: "Transient provider failure." }], "error", { input: 100 }),
			errorMessage: "503 service unavailable: overloaded_error retry-after-ms=50",
		};
		emitTurn(retryableError);
		await withTimeout(retryStarted.promise, 1000, "Retry start timed out");
		expect(session.isRetrying).toBe(true);

		const recovered = assistant(text("Recovered; continuing the active goal."), "stop", OVER_THRESHOLD);
		session.agent.emitExternalEvent({ type: "message_end", message: recovered });
		await withTimeout(retryEnded.promise, 1000, "Retry end timed out");
		// Subscribers see auto_retry_end before the lifecycle closes; the state must settle within the same task.
		await scheduler.yield();
		expect(session.isRetrying).toBe(false);
		session.agent.emitExternalEvent({ type: "agent_end", messages: [recovered] });
		await withTimeout(compactionDone.promise, 1000, "Compaction end timed out");
		await session.waitForIdle();
		expect(hooks.signals).toContain("compaction:start:threshold");
		expect(session.isRetrying).toBe(false);
	});

	it("removes orphan toolUse assistant before active-goal threshold compaction continuation", async () => {
		// #3175 review: an over-threshold active-goal turn that stops with an empty `toolUse` must still reach the
		// empty-stop cleanup, the only path that strips the orphan from context and history. Otherwise the next
		// Anthropic turn carries a `tool_use` block with no matching `tool_result`.
		setupGoalThreshold();
		emitTurn(assistant([], "toolUse", OVER_THRESHOLD));
		await session.waitForIdle();
		// The cleanup short-circuits before any compaction continuation.
		expect(hooks.signals).not.toContain("compaction:start:threshold");
		const orphanInBranch = sessionManager
			.getBranch()
			.some(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "toolUse",
			);
		expect(orphanInBranch).toBe(false);
	});

	it("has isCompacting true when the auto_compaction_start event fires", async () => {
		// The abort controller backing isCompacting must exist before the event, or input typed the instant the
		// loader appears is mis-routed into the core steering queue instead of the UI compaction queue.
		let capturedIsCompacting: boolean | undefined;
		const compactionDone = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") capturedIsCompacting = session.isCompacting;
			else if (event.type === "auto_compaction_end") compactionDone.resolve();
		});
		stubContinue();
		emitTurn(assistant(text("Done."), "stop", NEAR_FULL));
		await compactionDone.promise;
		expect(capturedIsCompacting).toBe(true);
	});

	it("forwards todo reminder lifecycle signals to extensions", async () => {
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		activateTodoTool(session, tempDir.path());
		session.setTodoPhases([
			{ name: "Execution", tasks: [{ content: "Finish pending task", status: "in_progress" }] },
		]);
		const reminderDone = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "todo_reminder") reminderDone.resolve();
		});
		emitTurn(assistant(text("Done."), "stop", { input: 100, output: 20 }));
		await withTimeout(reminderDone.promise, 1000, "Todo reminder timed out");
		// The extension notification and the resume it precedes settle behind the agent_end handler.
		await session.waitForIdle();
		expect(hooks.signals).toContain("todo:1/3");
		expect(continueSpy).toHaveBeenCalledTimes(1);
	});
});
