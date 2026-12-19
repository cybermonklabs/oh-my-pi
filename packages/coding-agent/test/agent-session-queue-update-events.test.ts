/**
 * Contract: `AgentSession` emits a `queue_update` session event — the RPC-facing
 * `{ steering, followUp }` snapshot mirrored by `getQueuedMessages()` — whenever
 * the displayable steering/follow-up queue actually changes, and never repeats
 * an unchanged snapshot. The agent's queue mutators (enqueue, dequeue on
 * delivery, remove, clear/restore) all funnel through one internal signal;
 * these tests prove the externally observable coalescing contract that signal
 * produces, not the internal wiring.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DeveloperMessage, DispatchHold, StopReason } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { CodexSteerPump } from "@oh-my-pi/pi-ai/providers/openai-codex/live-steering";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as collabRegistry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval";
import {
	type AnnotationContext,
	createAnnotationsAPI,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/api";
import * as annotationFullscreen from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/fullscreen";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createExtensionAgentActions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import {
	type BuiltinSlashCommandRuntime,
	executeBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as subagentBuild from "@oh-my-pi/pi-coding-agent/task/subagent-session-options";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { setKeybindings } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { refusalDisplayRows } from "../../agent/test/helpers";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { userTexts } from "./helpers/user-texts";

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
		vi.restoreAllMocks();
		removeSyncWithRetries(tempDir);
	});

	function createSession(
		responses: MockResponse[],
		followUpMode: "all" | "one-at-a-time" = "one-at-a-time",
		streamFn: StreamFn = createMockModel({ responses }).stream,
		options: { tools?: AgentTool[]; settings?: Record<string, unknown> } = {},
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
			settings: Settings.isolated({ "compaction.enabled": false, ...options.settings }),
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

	it.each(refusalDisplayRows())(
		"contains a %s session subscriber rejection without rejecting its catch child",
		async (_label, failure) => {
			const target = createSession([]);
			const rejection = Promise.withResolvers<void>();
			const settled = Promise.withResolvers<boolean>();
			const originalCatch = rejection.promise.catch.bind(rejection.promise);
			const spy = vi.spyOn(rejection.promise, "catch").mockImplementation(onRejected => {
				const child = originalCatch(onRejected);
				void child.then(
					() => settled.resolve(true),
					() => settled.resolve(false),
				);
				return child;
			});
			const received: string[] = [];
			const first = target.subscribe(event => {
				if (event.type === "notice") return rejection.promise;
			});
			const second = target.subscribe(event => {
				if (event.type === "notice") received.push(event.message);
			});
			try {
				target.emitNotice("info", "Rejected subscriber containment.");
				rejection.reject(failure);
				expect(await settled.promise, "The subscriber containment catch must fulfill").toBe(true);
				expect(received).toEqual(["Rejected subscriber containment."]);
			} finally {
				first();
				second();
				spy.mockRestore();
			}
		},
	);

	it.each(refusalDisplayRows())(
		"notifies later run-state listeners when a %s listener throws",
		async (_label, failure) => {
			const target = createSession([{ content: ["done"] }]);
			const received: string[] = [];
			const first = target.subscribeRunState(state => {
				if (state === "running") throw failure;
			});
			const second = target.subscribeRunState(state => received.push(state));
			try {
				const outcome = await target.prompt("hello").then(
					() => false,
					() => true,
				);
				await target.waitForIdle();
				expect(received).toEqual(["running", "idle"]);
				expect(outcome).toBe(false);
				expect(target.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			} finally {
				first();
				second();
			}
		},
	);

	it.each(refusalDisplayRows())(
		"notifies later session-change callbacks when a %s callback throws",
		async (_label, failure) => {
			const target = createSession([{ content: ["done"] }]);
			const previous = target.sessionId;
			const received: string[] = [];
			const first = target.registerSessionChangeCallback(() => {
				throw failure;
			});
			const second = target.registerSessionChangeCallback(() => received.push(target.sessionId));
			try {
				const outcome = await target.newSession().then(
					started => started,
					() => false,
				);
				expect(received).toEqual([target.sessionId]);
				expect(outcome).toBe(true);
				expect(target.sessionId).not.toBe(previous);
				await target.prompt("Usable after session change.");
				expect(target.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			} finally {
				first();
				second();
			}
		},
	);

	it.each(refusalDisplayRows())(
		"finishes a new session after its mode reconciler throws %s",
		async (_label, failure) => {
			const target = createSession([{ content: ["done"] }]);
			await target.steer("outgoing steer", undefined, { holdUntilNextRun: true });
			target.setSessionSwitchReconciler(async () => {
				throw failure;
			});
			const outcome = await target.newSession().then(
				value => ({ resolved: true, value }),
				() => ({ resolved: false }),
			);
			expect(outcome).toEqual({ resolved: true, value: true });
			expect(target.getQueuedMessages().steering).toEqual([]);
			await target.prompt("New-session work after reconciliation failure.");
			expect(target.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		},
	);

	for (const mode of ["throw", "reject"] as const) {
		it.each(refusalDisplayRows())(
			`delivers later steers when a %s onTaken sender ${mode}s`,
			async (_label, failure) => {
				const target = createSession([{ content: ["done"] }]);
				const rejection = Promise.withResolvers<void>();
				const settled = Promise.withResolvers<boolean>();
				const originalCatch = rejection.promise.catch.bind(rejection.promise);
				const spy = vi.spyOn(rejection.promise, "catch").mockImplementation(onRejected => {
					const child = originalCatch(onRejected);
					void child.then(
						() => settled.resolve(true),
						() => settled.resolve(false),
					);
					return child;
				});
				let later = 0;
				const recorded: string[] = [];
				const unsubscribe = target.subscribe(event => {
					if (event.type === "message_end" && event.message.role === "user")
						recorded.push(...userTexts([event.message]));
				});
				try {
					await target.steer("first", undefined, {
						holdUntilNextRun: true,
						onTaken: () => {
							if (mode === "throw") throw failure;
							rejection.reject(failure);
							return rejection.promise;
						},
					});
					await target.steer("second", undefined, {
						holdUntilNextRun: true,
						onTaken: () => {
							later++;
						},
					});
					const outcome = await target.prompt("Take the steers.").then(
						() => false,
						() => true,
					);
					if (mode === "reject") expect(await settled.promise, "The sender catch must fulfill").toBe(true);
					expect(later).toBe(1);
					expect(outcome).toBe(false);
					expect(target.getQueuedMessages().steering).toEqual([]);
					expect(recorded, "Later session subscribers must see the taken steer").toContain("first");
				} finally {
					unsubscribe();
					spy.mockRestore();
				}
			},
		);

		it.each(refusalDisplayRows())(
			`keeps held input usable when a %s onHeld sender ${mode}s`,
			async (_label, failure) => {
				const target = createSession([{ content: ["first reply"] }, { content: ["done"] }]);
				const rejection = Promise.withResolvers<void>();
				const settled = Promise.withResolvers<boolean>();
				const originalCatch = rejection.promise.catch.bind(rejection.promise);
				const spy = vi.spyOn(rejection.promise, "catch").mockImplementation(onRejected => {
					const child = originalCatch(onRejected);
					void child.then(
						() => settled.resolve(true),
						() => settled.resolve(false),
					);
					return child;
				});
				let later = 0;
				try {
					const outcome = await target
						.prompt("first held steer", {
							streamingBehavior: "steer",
							idleSteer: {
								queueId: "first-held",
								onTaken: () => {},
								onHeld: () => {
									if (mode === "throw") throw failure;
									rejection.reject(failure);
									return rejection.promise;
								},
							},
						})
						.then(
							() => false,
							() => true,
						);
					if (mode === "reject") expect(await settled.promise, "The sender catch must fulfill").toBe(true);
					await target.prompt("second held steer", {
						streamingBehavior: "steer",
						idleSteer: {
							queueId: "second-held",
							onTaken: () => {},
							onHeld: () => {
								later++;
							},
						},
					});
					expect(later).toBe(1);
					expect(outcome).toBe(false);
					await target.prompt("Take held input.");
					expect(target.getQueuedMessages().steering).toEqual([]);
					expect(target.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
				} finally {
					spy.mockRestore();
				}
			},
		);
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
			const running = target.prompt("start", { origin: "outside" });
			await opened;
			await target.steer("use tabs", undefined, { origin: "outside" });
			await running;
			await target.waitForIdle();

			expect({ calls: calls.length, ends, ...steerState(target) }).toEqual({
				calls: 1,
				ends: ["error"],
				queued: ["use tabs"],
				recorded: 0,
			});

			await target.prompt("next", { origin: "outside" });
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
				await target.prompt("start", { origin: "outside" });
				await target.followUp("check the tests", undefined, { origin: "outside" });
				await opened;
				await target.steer("use tabs", undefined, { origin: "outside" });
				await target.waitForIdle();

				expect({ calls: calls.length, ends, ...steerState(target) }).toEqual({
					calls: 2,
					ends: ["stop", "error"],
					queued: ["use tabs"],
					recorded: 0,
				});

				await target.prompt("next", { origin: "outside" });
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
			const running = target.prompt("start", { origin: "outside" });
			await opened;
			await target.steer("use tabs", undefined, { origin: "outside" });
			await running;
			await target.waitForIdle();

			await target.steer("also lint", undefined, { origin: "outside" });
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
				const running = target.prompt("start", { origin: "outside" });
				await opened;
				await target.steer("use tabs", undefined, { origin: "outside" });
				await running;
				await target.waitForIdle();

				await wake(target);
				await target.waitForIdle();
				expect({
					calls: calls.length,
					carried: occurrences(calls.slice(1).flat(), "use tabs"),
					...steerState(target),
				}).toEqual({ calls: runs, carried: 0, queued: ["use tabs"], recorded: 0 });

				await target.prompt("next", { origin: "outside" });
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
			const running = target.prompt("start", { origin: "outside" });
			await opened;
			await target.followUp("check the tests", undefined, { origin: "outside" });
			await target.steer("use tabs", undefined, { origin: "outside" });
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
			const running = target.prompt("start", { origin: "outside" });
			await opened;
			await target.steer("use tabs", undefined, { origin: "outside" });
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
			const running = target.prompt("start", { origin: "outside" });
			await opened;
			await target.steer("use tabs", undefined, { origin: "outside" });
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
			const running = steered.target.prompt("start", { origin: "outside" });
			await steered.opened;
			await steered.target.steer("use tabs", undefined, { origin: "outside" });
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

		for (const tail of ["unanswered prompt", "answered prompt", "summary only"] as const) {
			const origins =
				tail === "unanswered prompt"
					? ([
							["outside", "outside"],
							["inside", "inside"],
						] as const)
					: ([
							["ordinary", undefined],
							["outside", "outside"],
							["inside", "inside"],
						] as const);
			it.each(origins)(
				`uses a resume's %s origin with ${tail} to release retained input`,
				async (_label, origin) => {
					const { target, calls } = await refuseSteer();
					if (tail === "answered prompt") {
						target.agent.appendMessage(assistantMessage([{ type: "text", text: "The task was answered." }]));
					} else if (tail === "summary only") {
						target.agent.replaceMessages([
							{
								role: "compactionSummary",
								summary: "The user's unfinished task.",
								tokensBefore: 100,
								timestamp: 1,
							},
						]);
					}
					const before = target.messages.length;
					await target.resume({ origin });
					await target.waitForIdle();
					// A resume from inside the session is automatic: after the refused run it starts nothing, and its
					// continue waits for the next explicit request.
					const released = origin !== "inside";
					expect({
						ran: calls.length > 1,
						carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
						...steerState(target),
					}).toEqual({
						ran: released,
						carried: released,
						queued: released ? [] : ["use tabs"],
						recorded: released ? 1 : 0,
					});
					if (released && tail !== "unanswered prompt") {
						const directive = target.messages.slice(before).find(message => message.role === "developer");
						expect(directive).toMatchObject({ role: "developer", userInitiated: true });
					}
					await target.prompt("Explicit request after resume.", { origin: "outside" });
					await target.waitForIdle();
					await target.prompt("Another request must not deliver the retained input twice.", { origin: "outside" });
					await target.waitForIdle();
					expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
				},
			);
		}

		it.each([
			["ordinary", undefined],
			["outside", "outside"],
			["inside", "inside"],
		] as const)("uses a new steer's %s origin without changing its attribution", async (_label, origin) => {
			const { target, calls } = await refuseSteer();
			await target.steer("new automatic or explicit steer", undefined, { origin, attribution: "agent" });
			await target.waitForIdle();
			// Only a person's steer (`origin: "outside"`) carries authority after the refused run; one with no origin or
			// from inside the session is automatic and waits, with the withheld steer, for the next explicit request.
			const released = origin === "outside";
			expect({
				carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
				...steerState(target),
			}).toEqual({
				carried: released,
				queued: released ? [] : ["use tabs"],
				recorded: released ? 1 : 0,
			});
			expect(recordedInput(target, "new automatic or explicit steer")).toEqual(
				released ? [{ role: "user", attribution: "agent", userInitiated: undefined }] : [],
			);
			await target.prompt("Explicit request after steering.", { origin: "outside" });
			await target.waitForIdle();
			await target.prompt("Another explicit request after steering.", { origin: "outside" });
			await target.waitForIdle();
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			expect(recordedInput(target, "new automatic or explicit steer")).toEqual([
				{ role: "user", attribution: "agent", userInitiated: undefined },
			]);
		});

		it("delivers a vibe parent's streaming steer without releasing the worker's refused cohort", async () => {
			const wakeStreams = Promise.withResolvers<void>();
			const releaseWake = Promise.withResolvers<void>();
			const { target, calls } = await refuseSteer([
				async () => {
					wakeStreams.resolve();
					await releaseWake.promise;
					return { content: ["worker answered the automatic wake"] };
				},
			]);
			const waking = target.deliverIrcMessage({
				id: "vibe-worker-wake",
				from: "peer",
				to: MAIN_AGENT_ID,
				body: "automatic worker wake",
				ts: Date.now(),
			});
			await wakeStreams.promise;
			const ownerId = "vibe-origin-parent";
			const workerId = "vibe-origin-worker";
			const manager = new AsyncJobManager({});
			const jobId = manager.register(
				"task",
				"active real worker turn",
				async () => {
					await waking;
					return "worker turn ended";
				},
				{ ownerId },
			);
			const registry = VibeSessionRegistry.global();
			registry.registerRecordForTests({ id: workerId, ownerId, jobId });
			const ref = AgentRegistry.global().register({
				id: workerId,
				displayName: workerId,
				kind: "sub",
				parentId: ownerId,
				session: target,
				status: "running",
			});
			const parent = {
				getAgentId: () => ownerId,
				getSessionId: () => "test-parent-session",
				getSessionFile: () => null,
				asyncJobManager: manager,
			} as unknown as ToolSession;
			try {
				expect(await registry.send(parent, { session: workerId, message: "constraint from parent agent" })).toEqual(
					{
						id: workerId,
						mode: "steered",
					},
				);
				releaseWake.resolve();
				await waking;
				await target.waitForIdle();
				expect({
					parentInput: recordedInput(target, "constraint from parent agent"),
					parentSent: occurrences(calls.slice(1).flat(), "constraint from parent agent") > 0,
					carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
					...steerState(target),
				}).toEqual({
					parentInput: [{ role: "user", attribution: "agent", userInitiated: undefined }],
					parentSent: true,
					carried: false,
					queued: ["use tabs"],
					recorded: 0,
				});
				await target.prompt("A person's explicit request after the parent agent's steer.", { origin: "outside" });
				await target.waitForIdle();
				await target.prompt("Another explicit request must not redeliver that cohort.", { origin: "outside" });
				await target.waitForIdle();
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			} finally {
				releaseWake.resolve();
				await waking;
				await manager.getJob(jobId)?.promise;
				await manager.dispose();
				AgentRegistry.global().unregister(workerId, ref);
				VibeSessionRegistry.resetGlobalForTests();
			}
		});

		for (const deliverAs of [undefined, "nextTurn", "aside"] as const) {
			it.each([
				["outside", "outside", "agent"],
				["inside", "inside", "user"],
				["unflagged", undefined, "user"],
			] as const)(
				`uses idle ${deliverAs ?? "ordinary"} custom delivery's %s origin, not its attribution`,
				async (_label, origin, attribution) => {
					const { target, calls } = await refuseSteer();
					await target.sendCustomMessage(
						{ ...customPayload("idle origin-controlled request"), attribution },
						{ triggerTurn: true, deliverAs, origin },
					);
					await target.waitForIdle();
					const released = origin === "outside";
					// A message from inside the session after the refused run is held as a pending next-turn message:
					// no model call, until the next explicit prompt takes it. One from outside starts its own run, which
					// leaves the withheld steer for the person's next prompt.
					expect({
						ran: calls.length > 1,
						custom: customOccurrences(target),
						carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
						...steerState(target),
					}).toEqual({
						ran: released,
						custom: released ? ["idle origin-controlled request"] : [],
						carried: false,
						queued: ["use tabs"],
						recorded: 0,
					});
					const delivered = () =>
						target.messages.find(
							message => message.role === "custom" && message.content === "idle origin-controlled request",
						);
					if (released) expect(delivered()).toMatchObject({ role: "custom", attribution });
					await target.prompt("Explicit request after custom delivery.", { origin: "outside" });
					await target.waitForIdle();
					if (!released) expect(delivered()).toMatchObject({ role: "custom", attribution });
					await target.prompt("Another explicit request after custom delivery.", { origin: "outside" });
					await target.waitForIdle();
					expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
					expect(customOccurrences(target)).toEqual(["idle origin-controlled request"]);
				},
			);
		}

		it.each([
			["outside", "outside"],
			["inside", "inside"],
			["ordinary", undefined],
		] as const)("uses a streaming continue's %s origin before delivering queued input", async (_label, origin) => {
			const opened = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { target, calls } = await refuseSteer([
				async (_context, options) => {
					options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
					opened.resolve();
					await release.promise;
					return { content: ["interrupted automatic wake"] };
				},
			]);
			const waking = target.deliverIrcMessage({
				id: "continue-origin-wake",
				from: "peer",
				to: MAIN_AGENT_ID,
				body: "automatic wake",
				ts: Date.now(),
			});
			try {
				await opened.promise;
				await target.followUp("queued automatic input", undefined, { origin: "inside" });
				await target.resume({ origin });
				await waking;
				await target.waitForIdle();
				const released = origin !== "inside";
				expect({
					carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
					...steerState(target),
				}).toEqual({ carried: released, queued: released ? [] : ["use tabs"], recorded: released ? 1 : 0 });
				await target.prompt("Outside input after interrupt and send.", { origin: "outside" });
				await target.waitForIdle();
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			} finally {
				release.resolve();
				await waking;
			}
		});

		it("keeps a refused cohort withheld when an inside prompt becomes a held idle steer", async () => {
			const { target, calls } = await refuseSteer();
			await target.prompt("held automatic steer", {
				origin: "inside",
				attribution: "agent",
				streamingBehavior: "steer",
				idleSteer: {
					queueId: "held-automatic-steer",
					onTaken: () => {},
					onHeld: () => {},
				},
			});
			await target.deliverIrcMessage({
				id: "idle-steer-origin-wake",
				from: "peer",
				to: MAIN_AGENT_ID,
				body: "automatic wake",
				ts: Date.now(),
			});
			await target.waitForIdle();
			expect({
				delivered: recordedInput(target, "held automatic steer"),
				carried: occurrences(calls.slice(1).flat(), "use tabs"),
				...steerState(target),
			}).toEqual({
				// The held idle steer has no authority: the peer's wake carries only its own message.
				delivered: [],
				carried: 0,
				queued: ["use tabs"],
				recorded: 0,
			});
			await target.prompt("Outside input after idle steering.", { origin: "outside" });
			await target.waitForIdle();
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			expect(recordedInput(target, "held automatic steer")).toEqual([
				{ role: "user", attribution: "agent", userInitiated: undefined },
			]);
		});

		it.each([
			["automatic synthetic input", undefined, true, false],
			["explicit outside synthetic input", "outside", true, true],
			["explicit inside synthetic input", "inside", true, false],
			["ordinary unflagged input", undefined, false, false],
		] as const)("preserves a held idle steer's provenance for %s", async (_label, origin, synthetic, released) => {
			const { target, calls } = await refuseSteer();
			let held = 0;
			let taken = 0;
			await target.prompt("held provenance steer", {
				origin,
				synthetic,
				attribution: "agent",
				streamingBehavior: "steer",
				idleSteer: {
					queueId: "held-provenance-steer",
					onTaken: () => {
						taken++;
					},
					onHeld: () => {
						held++;
					},
				},
			});
			expect({ held, taken, calls: calls.length }).toEqual({ held: 1, taken: 0, calls: 1 });
			await target.deliverIrcMessage({
				id: "idle-steer-provenance-wake",
				from: "peer",
				to: MAIN_AGENT_ID,
				body: "automatic provenance wake",
				ts: Date.now(),
			});
			await target.waitForIdle();
			expect({
				delivered: recordedInput(target, "held provenance steer"),
				carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
				...steerState(target),
				held,
				taken,
			}).toEqual({
				// Without authority the held idle steer waits for the next explicit request: the peer's wake carries
				// only its own message.
				delivered: released ? [{ role: "user", attribution: "agent", userInitiated: undefined }] : [],
				carried: released,
				queued: released ? [] : ["use tabs"],
				recorded: released ? 1 : 0,
				held: 1,
				taken: released ? 1 : 0,
			});
			await target.prompt("Outside input after provenance steering.", { origin: "outside" });
			await target.waitForIdle();
			await target.prompt("No duplicate retained input after provenance steering.", { origin: "outside" });
			await target.waitForIdle();
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			expect(recordedInput(target, "held provenance steer")).toEqual([
				{ role: "user", attribution: "agent", userInitiated: undefined },
			]);
		});

		for (const via of ["prompt", "custom prompt", "custom message", "extension user message"] as const) {
			it.each([
				["outside", "outside"],
				["inside", "inside"],
				["unflagged", undefined],
			] as const)(
				`uses a streaming ${via} aside's %s origin to release only explicit input`,
				async (_label, origin) => {
					const opened = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					const { target, calls } = await refuseSteer([
						async () => {
							opened.resolve();
							await release.promise;
							return { content: ["automatic wake answered"] };
						},
					]);
					const waking = target.deliverIrcMessage({
						id: "aside-origin-wake",
						from: "peer",
						to: MAIN_AGENT_ID,
						body: "automatic wake",
						ts: Date.now(),
					});
					try {
						await opened.promise;
						const text = "origin-controlled streaming aside";
						if (via === "prompt") {
							await target.prompt(text, { origin, synthetic: true, streamingBehavior: "aside" });
						} else if (via === "custom prompt") {
							await target.promptCustomMessage(customPayload(text), { origin, streamingBehavior: "aside" });
						} else if (via === "custom message") {
							await target.sendCustomMessage(customPayload(text), { origin, deliverAs: "aside" });
						} else {
							await target.sendUserMessage(text, { origin, deliverAs: "aside", attribution: "agent" });
						}
						release.resolve();
						await waking;
						await target.waitForIdle();
						const delivered = via.startsWith("custom")
							? customOccurrences(target).filter(message => message === text).length
							: recordedInput(target, text).length;
						// A person's prompt-family aside releases the withheld steer; outside input through the send API
						// rides the run as its own input and leaves the steer for the person's next prompt.
						const released = origin === "outside" && (via === "prompt" || via === "custom prompt");
						expect({
							delivered,
							carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
							...steerState(target),
						}).toEqual({
							delivered: 1,
							carried: released,
							queued: released ? [] : ["use tabs"],
							recorded: released ? 1 : 0,
						});
						await target.prompt("Outside input after streaming aside.", { origin: "outside" });
						await target.waitForIdle();
						await target.prompt("A later request must not redeliver the cohort.", { origin: "outside" });
						await target.waitForIdle();
						expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
					} finally {
						release.resolve();
						await waking;
					}
				},
			);
		}

		// An unflagged prompt carries no authority: its streaming aside rides the wake's run as that run's input, and the
		// input a refusal withheld waits for the person's next prompt. Failure mode: the aside releases the cohort.
		it("keeps a refused cohort withheld for an unflagged streaming prompt aside", async () => {
			const opened = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { target, calls } = await refuseSteer([
				async () => {
					opened.resolve();
					await release.promise;
					return { content: ["automatic wake answered"] };
				},
			]);
			const waking = target.deliverIrcMessage({
				id: "ordinary-aside-wake",
				from: "peer",
				to: MAIN_AGENT_ID,
				body: "automatic wake",
				ts: Date.now(),
			});
			try {
				await opened.promise;
				const text = "ordinary streaming aside";
				await target.prompt(text, { streamingBehavior: "aside" });
				release.resolve();
				await waking;
				await target.waitForIdle();
				expect({
					delivered: recordedInput(target, text).length,
					carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
					...steerState(target),
				}).toEqual({ delivered: 1, carried: false, queued: ["use tabs"], recorded: 0 });
				await target.prompt("A later request must not redeliver the cohort.", { origin: "outside" });
				await target.waitForIdle();
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			} finally {
				release.resolve();
				await waking;
			}
		});

		it.each([
			["inside", "inside"],
			["ordinary", undefined],
			["outside", "outside"],
		] as const)("uses the leading prompt's %s origin for its follow-up batch", async (_label, origin) => {
			const { target, calls } = await refuseSteer();
			await target.prompt("leading batch input", { origin, followUps: ["batch follow-up input"] });
			await target.waitForIdle();
			const released = origin === "outside";
			// A leading prompt without authority after the refused run is held with its batch for the next explicit
			// request.
			const delivered = released ? [{ role: "user", attribution: "user", userInitiated: undefined }] : [];
			expect({
				leading: recordedInput(target, "leading batch input"),
				followUp: recordedInput(target, "batch follow-up input"),
				carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
				...steerState(target),
			}).toEqual({
				leading: delivered,
				followUp: delivered,
				carried: released,
				queued: released ? [] : ["use tabs", "leading batch input"],
				recorded: released ? 1 : 0,
			});
			await target.prompt("Outside input after follow-up batch.", { origin: "outside" });
			await target.waitForIdle();
			await target.prompt("Another explicit input after follow-up batch.", { origin: "outside" });
			await target.waitForIdle();
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			expect({
				leading: recordedInput(target, "leading batch input").length,
				followUp: recordedInput(target, "batch follow-up input").length,
			}).toEqual({ leading: 1, followUp: 1 });
		});

		it("delivers an extension agents.prompt without releasing the named agent's refused cohort", async () => {
			const { target, calls } = await refuseSteer();
			const id = "extension-origin-worker";
			const registry = AgentRegistry.global();
			const ref = registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: target,
				status: "idle",
			});
			try {
				await createExtensionAgentActions().agentsPrompt(id, "extension automatic assignment");
				await target.waitForIdle();
				// The extension's own prompt after the named agent's refused run is held for its next explicit request.
				expect({
					delivered: recordedInput(target, "extension automatic assignment"),
					carried: occurrences(calls.slice(1).flat(), "use tabs"),
					...steerState(target),
				}).toEqual({
					delivered: [],
					carried: 0,
					queued: ["use tabs", "extension automatic assignment"],
					recorded: 0,
				});
				await target.prompt("Outside input after extension assignment.", { origin: "outside" });
				await target.waitForIdle();
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
				expect(recordedInput(target, "extension automatic assignment")).toHaveLength(1);
			} finally {
				registry.unregister(id, ref);
			}
		});

		it.each(["open", "submit"] as const)(
			"starts a run for annotation %s only when it relays the person's overlay",
			async method => {
				const { target, calls } = await refuseSteer();
				vi.spyOn(annotationFullscreen, "showTextReviewOverlay").mockResolvedValue({
					action: "paste",
					annotations: [{ scope: "text", note: "operator feedback" }],
				});
				const pending: Promise<void>[] = [];
				const ctx = {
					mode: "tui",
					hasUI: true,
					cwd: tempDir,
					sessionManager: target.sessionManager,
					isIdle: () => !target.isStreaming,
					ui: { supportsEditor: true },
				} as unknown as AnnotationContext;
				const annotations = createAnnotationsAPI(
					() => ctx,
					(text, options) => {
						pending.push(target.sendUserMessage(text, options));
					},
				);
				const source = { kind: "text" as const, text: "review this source" };
				const result =
					method === "open"
						? await annotations.open({ source, deliver: "send" })
						: await annotations.submit({ source, notes: [{ note: "operator feedback" }], deliver: "send" });
				await Promise.all(pending);
				await target.waitForIdle();
				// The overlay a person opened relays their input from outside: it starts a run of its own, which leaves the
				// withheld steer for the person's next prompt. The extension's own submit is held for the next explicit
				// request.
				const ownRun = method === "open";
				const text = result?.text ?? "";
				expect({
					delivered: recordedInput(target, text),
					carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
					...steerState(target),
				}).toEqual({
					delivered: ownRun ? [{ role: "user", attribution: "user", userInitiated: undefined }] : [],
					carried: false,
					queued: ownRun ? ["use tabs"] : ["use tabs", text],
					recorded: 0,
				});
				await target.prompt("Outside input after annotation delivery.", { origin: "outside" });
				await target.waitForIdle();
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
				expect(recordedInput(target, text)).toHaveLength(1);
			},
		);

		it("delivers an executor follow-up assignment without releasing the child's refused cohort", async () => {
			const { target, calls } = await refuseSteer();
			const id = "executor-origin-worker";
			const registry = AgentRegistry.global();
			const ref = registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: target,
				status: "idle",
			});
			try {
				const result = await runSubagentFollowUpTurn({
					id,
					agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
					message: "parent executor assignment",
					structured: false,
					storeMaskCwd: tempDir,
				});
				await target.waitForIdle();
				expect({
					exitCode: result.exitCode,
					delivered: recordedInput(target, "parent executor assignment"),
					carried: occurrences(calls.slice(1).flat(), "use tabs"),
					...steerState(target),
				}).toEqual({
					exitCode: 0,
					delivered: [{ role: "user", attribution: "agent", userInitiated: undefined }],
					carried: 0,
					queued: ["use tabs"],
					recorded: 0,
				});
				await target.prompt("Outside input after executor assignment.", { origin: "outside" });
				await target.waitForIdle();
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			} finally {
				await AgentLifecycleManager.global().release(id, ref);
				registry.unregister(id, ref);
			}
		});

		it("delivers an executor's initial assignment without releasing input refused during startup", async () => {
			const build = subagentBuild.buildSubagentSession;
			const calls: string[][] = [];
			let child: AgentSession | undefined;
			vi.spyOn(subagentBuild, "buildSubagentSession").mockImplementation(async options => {
				const target = await build(options);
				child = session = target;
				const opened = Promise.withResolvers<void>();
				const later = createMockModel({ handler: { content: ["completed assignment"] } });
				target.agent.streamFn = async (model, context, streamOptions) => {
					calls.push(userTexts(context.messages));
					if (calls.length > 1) return later.stream(model, context, streamOptions);
					const live = streamOptions?.liveSteering;
					if (!live) throw new Error("Expected live steering for startup refusal");
					const response = new AssistantMessageEventStream();
					const partial = assistantMessage([]);
					const pump = new CodexSteerPump(
						live,
						{
							steer: async () => {
								throw new Error("Refused startup input must never send");
							},
						},
						messages => messages.map(message => ({ role: "user", content: message.content })),
						{
							hold: refusingOnce(2, new Error("startup input held for review")),
							signal: streamOptions?.signal,
							onDispatchRefusal: error => {
								target.primaryRunRefusalRecorder()(error);
								response.push({
									type: "error",
									reason: "error",
									error: {
										...partial,
										stopReason: "error",
										errorMessage: String(error),
									},
								});
							},
						},
					);
					response.push({ type: "start", partial });
					pump.start("startup-response");
					opened.resolve();
					void response.result().finally(() => pump.finish());
					return response;
				};
				const startup = target.prompt("startup extension request", { origin: "inside" });
				await opened.promise;
				await target.steer("use tabs", undefined, { origin: "outside" });
				await startup;
				await target.waitForIdle();
				expect(steerState(target)).toEqual({ queued: ["use tabs"], recorded: 0 });
				return target;
			});
			const id = "executor-initial-origin-worker";
			try {
				const result = await runSubprocess({
					cwd: tempDir,
					id,
					index: 0,
					task: "parent initial executor assignment",
					structured: false,
					agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled", tools: [] },
					modelOverride: "anthropic/claude-sonnet-4-5",
					authStorage,
					modelRegistry,
					settings: Settings.isolated({
						"task.agentIdleTtlMs": 0,
						"async.enabled": false,
						"compaction.enabled": false,
						"retry.enabled": false,
						"todo.enabled": false,
						"todo.reminders": false,
						"advisor.enabled": false,
						"providers.openaiLiveSteering": true,
					}),
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
				});
				if (!child) throw new Error("Executor did not create its session");
				expect({
					exitCode: result.exitCode,
					delivered: recordedInput(child, "parent initial executor assignment"),
					carried: occurrences(calls.slice(1).flat(), "use tabs"),
					...steerState(child),
				}).toEqual({
					exitCode: 0,
					delivered: [{ role: "user", attribution: "agent", userInitiated: undefined }],
					carried: 0,
					queued: ["use tabs"],
					recorded: 0,
				});
				await child.prompt("Outside input after initial assignment.", { origin: "outside" });
				await child.waitForIdle();
				expect(steerState(child)).toEqual({ queued: [], recorded: 1 });
			} finally {
				await AgentLifecycleManager.global().release(id);
			}
		});

		it("delivers vibe idle and queued assignments without releasing the worker's refused cohort", async () => {
			const assignment = {
				content: [{ type: "toolCall" as const, name: "yield", arguments: { data: "assignment done" } }],
			};
			const { target, calls } = await refuseSteer([assignment, assignment]);
			target.agent.setTools([new YieldTool({ cwd: tempDir, settings: target.settings } as ToolSession)]);
			const ownerId = "vibe-idle-origin-parent";
			const id = "vibe-idle-origin-worker";
			const registry = AgentRegistry.global();
			const ref = registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId: ownerId,
				session: target,
				status: "idle",
			});
			const manager = new AsyncJobManager({});
			const vibe = VibeSessionRegistry.global();
			vibe.registerRecordForTests({ id, ownerId, state: "idle" });
			const parent: ToolSession = {
				cwd: tempDir,
				hasUI: false,
				settings: target.settings,
				asyncJobManager: manager,
				getAgentId: () => ownerId,
				getSessionId: () => "test-parent-session",
				getSessionFile: () => null,
				getSessionSpawns: () => null,
			};
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const setItems = target.setWorkPoolYieldItems.bind(target);
			let installs = 0;
			vi.spyOn(target, "setWorkPoolYieldItems").mockImplementation(async items => {
				if (++installs === 1) {
					entered.resolve();
					await release.promise;
				}
				return setItems(items);
			});
			try {
				const first = await vibe.send(parent, { session: id, message: "idle vibe assignment" });
				if (first.mode !== "turn" || first.jobId === undefined)
					throw new Error("Expected an idle worker's new turn");
				await entered.promise;
				expect(await vibe.send(parent, { session: id, message: "queued vibe assignment" })).toEqual({
					id,
					mode: "queued",
				});
				release.resolve();
				await manager.getJob(first.jobId)?.promise;
				const next = await vibe.wait(parent, { sessions: [id] });
				await target.waitForIdle();
				expect({
					settled: next.settled.map(turn => turn.status),
					idle: recordedInput(target, "idle vibe assignment"),
					queuedAssignment: recordedInput(target, "queued vibe assignment"),
					carried: occurrences(calls.slice(1).flat(), "use tabs"),
					...steerState(target),
				}).toEqual({
					settled: ["completed"],
					idle: [{ role: "user", attribution: "agent", userInitiated: undefined }],
					queuedAssignment: [{ role: "user", attribution: "agent", userInitiated: undefined }],
					carried: 0,
					queued: ["use tabs"],
					recorded: 0,
				});
				await target.prompt("Outside input after queued vibe assignments.", { origin: "outside" });
				await target.waitForIdle();
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			} finally {
				release.resolve();
				await manager.dispose();
				await AgentLifecycleManager.global().release(id, ref);
				registry.unregister(id, ref);
				VibeSessionRegistry.resetGlobalForTests();
			}
		});

		// A custom prompt a person submits (origin "outside") is an explicit request: the withheld steer goes with its
		// run, once. One an agent submits is not (control): the steer stays withheld. Failure mode: the custom prompt
		// starts its run without releasing the withheld steer, which waits for yet another request.
		it.each([
			["a user's custom prompt takes it", "user", { origin: "outside" }, 1],
			["an agent's custom prompt leaves it withheld (control)", "agent", undefined, 0],
		] as const)("%s", async (_name, attribution, origin, carried) => {
			const { target, calls } = await refuseSteer();

			const dispatched = await target.promptCustomMessage(
				{ ...customPayload("custom request"), attribution },
				origin,
			);
			await target.waitForIdle();
			// With no origin after the refused run, the agent's custom prompt is not dispatched: no run starts.
			expect({
				dispatched,
				calls: calls.length,
				carried: occurrences(calls[1] ?? [], "use tabs"),
				...steerState(target),
			}).toEqual({
				dispatched: carried === 1,
				calls: carried ? 2 : 1,
				carried,
				queued: carried ? [] : ["use tabs"],
				recorded: carried,
			});
			if (!carried) {
				await target.prompt("next", { origin: "outside" });
				await target.waitForIdle();
				expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			}
		});

		// A custom steer a person queues through a prompt-family entry (origin "outside") while a run the session started
		// on its own streams (a peer's IRC wake) is explicit input: the withheld steer goes with it at that run's next
		// steering poll, once. Outside input through the send API rides the run as its own input and leaves the withheld
		// steer for the person's next prompt, as an agent's custom steer does (control). Failure mode: the custom prompt
		// path queues the steer without releasing the withheld one, which waits for yet another request.
		it.each([
			["a user's custom message", "user", "send", { origin: "outside" }, 0],
			["a user's queued custom prompt", "user", "prompt", { origin: "outside" }, 1],
			["an agent's custom message (control)", "agent", "send", {}, 0],
		] as const)(
			"lets %s queued during an automatic run take the withheld steer",
			async (_name, attribution, via, origin, carried) => {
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
				if (via === "send") await target.sendCustomMessage(payload, { deliverAs: "steer", ...origin });
				else await target.promptCustomMessage(payload, { streamingBehavior: "steer", ...origin });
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

		/** Every user or developer message of the transcript that carries `text`, with the fields turn accounting reads. */
		function recordedInput(target: AgentSession, text: string) {
			return target.messages.flatMap(message => {
				if (message.role !== "user" && message.role !== "developer") return [];
				const content =
					typeof message.content === "string"
						? message.content
						: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
				if (!content.includes(text)) return [];
				return [
					{
						role: message.role,
						attribution: message.attribution,
						userInitiated: "userInitiated" in message ? message.userInitiated : undefined,
					},
				];
			});
		}

		/** Runs `submit` idle, or while a peer's IRC wake streams a run the session started on its own. */
		async function submitAfterRefusal(
			when: "idle" | "streaming",
			submit: (target: AgentSession) => Promise<unknown>,
		) {
			const wakeStreams = Promise.withResolvers<void>();
			const releaseWake = Promise.withResolvers<void>();
			const refused = await refuseSteer(
				when === "streaming"
					? [
							async () => {
								wakeStreams.resolve();
								await releaseWake.promise;
								return { content: ["answered the wake"] };
							},
						]
					: [],
			);
			if (when === "idle") {
				await submit(refused.target);
			} else {
				const waking = refused.target.deliverIrcMessage({
					id: "m1",
					from: "peer",
					to: MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await wakeStreams.promise;
				await submit(refused.target);
				releaseWake.resolve();
				await waking;
			}
			await refused.target.waitForIdle();
			return refused;
		}

		const REMINDER = "AUTOMATIC-SYNTHETIC-REMINDER";
		const ACTION = "DELIBERATE-SYNTHETIC-ACTION";
		const CUSTOM_REMINDER = "USER-ATTRIBUTED-CUSTOM-INPUT";
		const EXTENSION_INPUT = "EXTENSION-USER-MESSAGE";
		/** Explicit input releases the withheld cohort without changing its attribution. */
		const EXPLICIT = { origin: "outside" } as const;

		// Unflagged synthetic input is input the session makes on its own: a commit agent's or a task's reminder, a
		// notice. It goes out, but it releases nothing a refusal withheld, on the prompt or the follow-up route, idle or
		// while an automatic run streams; the next explicit request delivers the withheld steer once. Failure mode: the
		// synthetic routes release withheld input as explicit input does, and the reminder's run carries the steer.
		it.each([
			[
				"an idle commit reminder prompt",
				"idle",
				(target: AgentSession) =>
					target.prompt(REMINDER, { attribution: "agent", expandPromptTemplates: false, synthetic: true }),
			],
			[
				"an idle task reminder prompt",
				"idle",
				(target: AgentSession) =>
					target.prompt(REMINDER, {
						attribution: "agent",
						synthetic: true,
						runCommands: false,
						throwOnDrop: true,
					}),
			],
			[
				"an idle synthetic follow-up",
				"idle",
				(target: AgentSession) => target.followUp(REMINDER, undefined, { synthetic: true }),
			],
			[
				"a synthetic follow-up during an automatic run",
				"streaming",
				(target: AgentSession) => target.followUp(REMINDER, undefined, { synthetic: true }),
			],
			[
				"a synthetic prompt queued during an automatic run",
				"streaming",
				(target: AgentSession) => target.prompt(REMINDER, { synthetic: true, streamingBehavior: "followUp" }),
			],
		] as const)("keeps a withheld steer out of %s", async (_name, when, submit) => {
			const { target, calls } = await submitAfterRefusal(when, submit);
			// Idle after the refused run, the reminder starts no run: it waits for the next explicit request.
			expect({
				reminder: recordedInput(target, REMINDER).length,
				carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
				...steerState(target),
			}).toEqual({ reminder: when === "idle" ? 0 : 1, carried: false, queued: ["use tabs"], recorded: 0 });

			await target.prompt("next", { origin: "outside" });
			await target.waitForIdle();
			expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			expect(recordedInput(target, REMINDER)).toHaveLength(1);
		});

		// A person's custom input carries the origin "outside" (the CLI's, RPC's and ACP's skill commands pass it). Custom
		// input with no origin is the session's or an extension's own, even when it is attributed to the user: it goes
		// out, but it releases nothing a refusal withheld, idle or queued during an automatic run, and the next explicit
		// request delivers the withheld steer once. Failure mode: user attribution alone releases the cohort.
		it.each([
			[
				"idle custom prompt",
				"idle",
				(target: AgentSession) => target.promptCustomMessage(customPayload(CUSTOM_REMINDER)),
			],
			[
				"custom message queued during an automatic run",
				"streaming",
				(target: AgentSession) => target.sendCustomMessage(customPayload(CUSTOM_REMINDER), { deliverAs: "steer" }),
			],
			[
				"custom prompt queued during an automatic run",
				"streaming",
				(target: AgentSession) =>
					target.promptCustomMessage(customPayload(CUSTOM_REMINDER), { streamingBehavior: "steer" }),
			],
		] as const)(
			"keeps a withheld steer out of a user-attributed %s without an origin",
			async (_name, when, submit) => {
				const { target, calls } = await submitAfterRefusal(when, submit);
				// Idle after the refused run, a custom prompt with no origin is not dispatched: no run starts.
				const notDispatched = when === "idle";
				expect({
					custom: customOccurrences(target),
					carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
					...steerState(target),
				}).toEqual({
					custom: notDispatched ? [] : [CUSTOM_REMINDER],
					carried: false,
					queued: ["use tabs"],
					recorded: 0,
				});

				await target.prompt("next", { origin: "outside" });
				await target.waitForIdle();
				expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
				expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			},
		);

		// An extension's `sendUserMessage` or `sendUserInput` with no origin is the extension's own input: it goes out as
		// the user's message queued during an automatic run, idle it is held, and it releases nothing a refusal withheld
		// until an explicit request does, once. With the origin "outside" (an extension relaying a person's turn) either
		// starts a run of its own input, which leaves the steer for the person's next prompt. Failure mode: the
		// extension's input, relayed or not, releases the cohort as a person's typed prompt does.
		it.each([
			[
				"user message sent idle",
				"idle",
				undefined,
				(session: AgentSession) => session.sendUserMessage(EXTENSION_INPUT),
			],
			[
				"user message sent queued as a steer during an automatic run",
				"streaming",
				undefined,
				(session: AgentSession) => session.sendUserMessage(EXTENSION_INPUT),
			],
			[
				"user message sent queued as a follow-up during an automatic run",
				"streaming",
				undefined,
				(session: AgentSession) => session.sendUserMessage(EXTENSION_INPUT, { deliverAs: "followUp" }),
			],
			[
				"user message sent idle from outside the session",
				"idle",
				"outside",
				(session: AgentSession) => session.sendUserMessage(EXTENSION_INPUT, { origin: "outside" }),
			],
			[
				"user message sent queued as a follow-up from outside the session",
				"streaming",
				"outside",
				(session: AgentSession) =>
					session.sendUserMessage(EXTENSION_INPUT, { deliverAs: "followUp", origin: "outside" }),
			],
			[
				"user input sent idle",
				"idle",
				undefined,
				(session: AgentSession) => sendSessionUserInput(session, EXTENSION_INPUT),
			],
			[
				"user input sent queued as a steer during an automatic run",
				"streaming",
				undefined,
				(session: AgentSession) => sendSessionUserInput(session, EXTENSION_INPUT),
			],
			[
				"user input sent idle from outside the session",
				"idle",
				"outside",
				(session: AgentSession) => sendSessionUserInput(session, EXTENSION_INPUT, { origin: "outside" }),
			],
		] as const)("delivers an extension's %s", async (_name, when, origin, send) => {
			const { target, calls } = await submitAfterRefusal(when, send);
			// Idle after the refused run, the extension's own input is held for the next explicit request: no run starts.
			const held = origin !== "outside" && when === "idle";
			expect({
				input: recordedInput(target, EXTENSION_INPUT),
				carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
				...steerState(target),
			}).toEqual({
				input: held ? [] : [{ role: "user", attribution: "user", userInitiated: undefined }],
				carried: false,
				queued: held ? ["use tabs", EXTENSION_INPUT] : ["use tabs"],
				recorded: 0,
			});

			await target.prompt("next", { origin: "outside" });
			await target.waitForIdle();
			expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
			expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
			if (held) expect(occurrences(calls.at(-1) ?? [], EXTENSION_INPUT)).toBe(1);
		});

		// Controls: a deliberate action submitted as synthetic input (plan approval, the guided-goal and ratchet
		// kickoffs) carries the explicit release origin and still releases the withheld steer, once, idle or queued
		// behind a streaming run. The origin changes neither the message's attribution nor turn accounting.
		it.each([
			[
				"an idle synthetic prompt",
				"idle",
				(target: AgentSession) => target.prompt(ACTION, { synthetic: true, ...EXPLICIT }),
			],
			[
				"a synthetic follow-up queued behind a streaming run",
				"streaming",
				(target: AgentSession) => target.followUp(ACTION, undefined, { synthetic: true, ...EXPLICIT }),
			],
		] as const)("releases a withheld steer once for a deliberate action's %s", async (_name, when, submit) => {
			const { target, calls } = await submitAfterRefusal(when, submit);
			expect({
				action: recordedInput(target, ACTION),
				carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
				...steerState(target),
			}).toEqual({
				action: [{ role: "developer", attribution: "agent", userInitiated: undefined }],
				carried: true,
				queued: [],
				recorded: 1,
			});
		});

		// The same control through the real `/ratchet` TUI caller: it submits its kickoff as synthetic input with the
		// origin a person's command carries, idle as a prompt and behind a streaming run as a follow-up. The kickoff
		// releases the withheld steer once and stays the agent's developer message.
		it.each(["idle", "streaming"] as const)(
			"releases a withheld steer once for a %s /ratchet kickoff",
			async when => {
				const { target, calls } = await submitAfterRefusal(when, async session => {
					const ratchet: EvalPreludeDefinition = {
						name: "ratchet",
						documentation: "",
						javascript: "",
						python: "",
						exports: [],
						invoke: async () => ({ content: [] }),
					};
					vi.spyOn(session, "getEnabledToolNames").mockReturnValue(["eval", "task", "ask"]);
					vi.spyOn(session, "getEvalPreludes").mockReturnValue([ratchet]);
					const runtime = {
						ctx: { session, showWarning: () => {}, editor: { setText: () => {} } },
					} as unknown as BuiltinSlashCommandRuntime;
					expect(await executeBuiltinSlashCommand("/ratchet the inbox router", runtime)).toBe(true);
				});
				const kickoff = target.messages.filter(
					(message): message is DeveloperMessage =>
						message.role === "developer" && JSON.stringify(message.content).includes("inbox router"),
				);
				expect({
					kickoff: kickoff.map(message => ({
						attribution: message.attribution,
						userInitiated: "userInitiated" in message ? message.userInitiated : undefined,
					})),
					carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
					...steerState(target),
				}).toEqual({
					kickoff: [{ attribution: "agent", userInitiated: undefined }],
					carried: true,
					queued: [],
					recorded: 1,
				});
			},
		);

		const PEER_PROMPT = "COLLAB-PEER-PROMPT";

		/**
		 * A writable peer of a real collab room around `target` sends `text` as its prompt; resolves once the session
		 * took it. The relay is in memory, and the room keeps hosting without its local discovery entry.
		 */
		async function sendCollabPeerPrompt(target: AgentSession, text: string): Promise<void> {
			installInMemoryRelay();
			const publish = vi
				.spyOn(collabRegistry, "publishCollabHost")
				.mockRejectedValue(new Error("no collab discovery in this test"));
			const submit = target.promptCustomMessage.bind(target);
			const taken = Promise.withResolvers<void>();
			const prompting = vi.spyOn(target, "promptCustomMessage").mockImplementation(async (...args) => {
				try {
					return await submit(...args);
				} finally {
					taken.resolve();
				}
			});
			const host = new CollabHost(
				createInteractiveModeContext({
					session: target,
					sessionManager: target.sessionManager,
					statusLine: {
						setCollabStatus: () => {},
						getCachedContextBreakdown: () => ({ usedTokens: 0, contextWindow: 0 }),
					},
				}),
			);
			let guest: CollabSocket | undefined;
			try {
				await host.start("ws://localhost:8788", "https://collab.example");
				const link = parseCollabLink(host.link);
				if ("error" in link || !link.writeToken) throw new Error("writable collab link missing");
				const writeToken = Buffer.from(link.writeToken).toString("base64url");
				const peer = new CollabSocket({ wsUrl: link.wsUrl, role: "guest", key: await importRoomKey(link.key) });
				guest = peer;
				const welcomed = Promise.withResolvers<void>();
				peer.onFrame = frame => {
					if (frame.t === "welcome") welcomed.resolve();
				};
				peer.onOpen = () => peer.send({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken });
				peer.connect();
				await welcomed.promise;
				peer.send({ t: "prompt", text });
				await taken.promise;
			} finally {
				guest?.close();
				await host.stop("test done");
				prompting.mockRestore();
				publish.mockRestore();
				uninstallInMemoryRelay();
			}
		}

		/** The collab peers' prompts in the session file, with what turn accounting and the transcript read. */
		function collabPrompts(target: AgentSession) {
			return target.sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "custom_message" && entry.customType === "collab-prompt"
						? [{ content: entry.content, attribution: entry.attribution, details: entry.details }]
						: [],
				);
		}

		// A writable collab peer is a person acting through the room, so its prompt is input from outside the session:
		// idle, or queued as a steer while a run the session started on its own streams, it goes out once, as the peer's
		// own user-attributed prompt, and releases the steer a refusal withheld, once. Failure mode: the peer's prompt
		// carries no origin and leaves the withheld steer queued, or loses its attribution or its queue chip.
		it.each(["idle", "streaming"] as const)(
			"releases a withheld steer once for a %s collab peer prompt",
			async when => {
				let queuedDuringRun: readonly string[] | undefined;
				const { target, calls } = await submitAfterRefusal(when, async session => {
					await sendCollabPeerPrompt(session, PEER_PROMPT);
					if (when === "streaming") queuedDuringRun = session.getQueuedMessages().steering;
				});
				expect({
					prompts: collabPrompts(target),
					queuedDuringRun,
					carried: occurrences(calls.slice(1).flat(), "use tabs") > 0,
					...steerState(target),
				}).toEqual({
					prompts: [{ content: PEER_PROMPT, attribution: "user", details: { from: "writer" } }],
					queuedDuringRun: when === "streaming" ? ["use tabs", PEER_PROMPT] : undefined,
					carried: true,
					queued: [],
					recorded: 1,
				});
			},
		);

		describe("interactive mode input", () => {
			const FEEDBACK = "PLAN-REFINEMENT-FEEDBACK";
			const LOOP_PROMPT = "LOOP-PROMPT";
			let settingsDir: string;

			beforeAll(async () => {
				settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-queue-interactive-"));
				initTheme();
				resetSettingsForTest();
				await Settings.init({ inMemory: true, cwd: settingsDir });
			});

			afterAll(() => {
				resetSettingsForTest();
				setKeybindings(KeybindingsManager.inMemory());
				removeSyncWithRetries(settingsDir);
			});

			describe("plan review picks", () => {
				// A plan review pick starts the next run: a refinement as a prompt, an approval as the plan-approved synthetic
				// prompt. A person's pick in the review, or an extension's pick that says it relays a person's
				// (`origin: "outside"`), is explicit input and releases the steer a refusal withheld, once. An extension's own
				// pick, with no origin, is input from inside the session: after the refused run it starts no run and waits,
				// with the withheld steer, for an explicit request that takes both, once. Failure mode: an extension's pick
				// starts a run after the refusal or releases the withheld steer, or a person's pick no longer does.
				it.each([
					["an extension's refinement", "refine", undefined],
					["an extension's approval", "keep", undefined],
					["an extension's refinement from outside the session", "refine", "outside"],
					["an extension's approval from outside the session", "keep", "outside"],
					["a local person's refinement", "local", "outside"],
				] as const)("delivers %s", async (_name, pick, origin) => {
					const { target, calls } = await refuseSteer();
					const mode = new InteractiveMode(target, "test");
					try {
						const planFilePath = "local://PLAN.md";
						await Bun.write(
							resolveLocalUrlToPath(planFilePath, {
								getArtifactsDir: () => target.sessionManager.getArtifactsDir(),
								getSessionId: () => target.sessionManager.getSessionId(),
							}),
							"# Plan\n\nDo the thing.",
						);
						mode.planModeEnabled = true;
						mode.planModePlanFilePath = planFilePath;
						if (pick === "local") {
							vi.spyOn(mode, "showPlanReview").mockImplementation(async (_plan, _title, _options, dialog) => {
								dialog?.onFeedbackChange?.(FEEDBACK);
								return "Refine plan";
							});
						} else {
							// The extension answers the review as `plan_review_requested` reaches it.
							Object.defineProperty(target, "extensionRunner", {
								configurable: true,
								get: () => ({
									emit: (event: { type: string; reviewId?: string }) => {
										if (event.type === "plan_review_requested" && event.reviewId) {
											mode.resolvePlanReview(event.reviewId, pick, { feedback: FEEDBACK, origin });
										}
										return Promise.resolve();
									},
								}),
							});
						}
						const callsBefore = calls.length;
						await mode.handlePlanApproval({ planFilePath, planExists: true, title: "PLAN" });
						await target.waitForIdle();
						const released = origin === "outside";
						// An extension's own pick after the refused run is held for the next explicit request: no run starts.
						const held = !released;
						expect({
							ran: calls.length > callsBefore,
							refinement: recordedInput(target, FEEDBACK).length,
							carried: occurrences(calls.slice(callsBefore).flat(), "use tabs") > 0,
							...steerState(target),
						}).toEqual({
							ran: !held,
							refinement: held || pick === "keep" ? 0 : 1,
							carried: released,
							// The held plan-approved prompt is synthetic: queued, but not listed with the user's queued messages.
							queued: released ? [] : pick === "refine" ? ["use tabs", FEEDBACK] : ["use tabs"],
							recorded: released ? 1 : 0,
						});

						await target.prompt("next", { origin: "outside" });
						await target.waitForIdle();
						expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
						expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
						if (held && pick === "refine") expect(recordedInput(target, FEEDBACK)).toHaveLength(1);
						if (held && pick === "keep") expect(occurrences(calls.at(-1) ?? [], "Do the thing.")).toBe(1);
					} finally {
						mode.stop();
					}
				});

				// The app submits a refinement through the interactive dispatch (`onInputCallback`, then
				// `submitInteractiveInput`), as it does the loop's resubmission. An extension's own refinement after the
				// refused run is held there for the next explicit request, not dropped as the loop's resubmission is (the
				// `/loop` rows below are the control). Failure mode: the refinement is dropped, or starts a run.
				it("holds an extension's refinement submitted through the interactive dispatch", async () => {
					const { target, calls } = await refuseSteer();
					const mode = new InteractiveMode(target, "test");
					const submitted = Promise.withResolvers<SubmittedUserInput>();
					mode.onInputCallback = input => submitted.resolve(input);
					try {
						const planFilePath = "local://PLAN.md";
						await Bun.write(
							resolveLocalUrlToPath(planFilePath, {
								getArtifactsDir: () => target.sessionManager.getArtifactsDir(),
								getSessionId: () => target.sessionManager.getSessionId(),
							}),
							"# Plan\n\nDo the thing.",
						);
						mode.planModeEnabled = true;
						mode.planModePlanFilePath = planFilePath;
						Object.defineProperty(target, "extensionRunner", {
							configurable: true,
							get: () => ({
								emit: (event: { type: string; reviewId?: string }) => {
									if (event.type === "plan_review_requested" && event.reviewId) {
										mode.resolvePlanReview(event.reviewId, "refine", { feedback: FEEDBACK });
									}
									return Promise.resolve();
								},
							}),
						});
						const callsBefore = calls.length;
						await mode.handlePlanApproval({ planFilePath, planExists: true, title: "PLAN" });
						await submitInteractiveInput(mode, target, await submitted.promise);
						await target.waitForIdle();
						expect({
							ran: calls.length > callsBefore,
							refinement: recordedInput(target, FEEDBACK).length,
							...steerState(target),
						}).toEqual({ ran: false, refinement: 0, queued: ["use tabs", FEEDBACK], recorded: 0 });

						await target.prompt("next", { origin: "outside" });
						await target.waitForIdle();
						expect({
							steer: occurrences(calls.at(-1) ?? [], "use tabs"),
							refinement: occurrences(calls.at(-1) ?? [], FEEDBACK),
							...steerState(target),
						}).toEqual({ steer: 1, refinement: 1, queued: [], recorded: 1 });
					} finally {
						mode.stop();
					}
				});
			});

			// `/loop` repeats the prompt a person typed. The person's own submission of it is input from outside the
			// session and releases the steer a refusal withheld, once (control). The loop's automatic resubmission after
			// the refused run is dropped: no run, nothing queued from the loop, and the next explicit request takes only
			// the withheld steer, once. Failure mode: the loop's resubmission starts a run, or waits for the person's next
			// prompt.
			it.each([
				["the loop's automatic resubmission", "loop"],
				["the person's typed loop prompt", "typed"],
			] as const)("delivers %s through the interactive dispatch", async (_name, producer) => {
				const { target, calls } = await refuseSteer();
				const mode = new InteractiveMode(target, "test");
				const resubmitted = Promise.withResolvers<SubmittedUserInput>();
				mode.onInputCallback = input => resubmitted.resolve(input);
				try {
					await mode.handleLoopCommand("");
					mode.setLoopPrompt(LOOP_PROMPT);
					let input: SubmittedUserInput;
					if (producer === "loop") {
						// The loop's own timer resubmits the prompt after its brief Esc window.
						mode.armLoopAutoSubmit();
						input = await resubmitted.promise;
					} else {
						// The input controller's Enter: the shape it hands the interactive dispatch.
						input = mode.startPendingSubmission(
							{ text: LOOP_PROMPT, streamingBehavior: "steer", origin: "outside" },
							{ clearEditor: false },
						);
					}
					mode.disableLoopMode();
					const callsBefore = calls.length;
					await submitInteractiveInput(mode, target, input);
					await target.waitForIdle();
					const released = producer === "typed";
					// After the refused run the loop's own resubmission is dropped: no run, nothing queued from the loop.
					const dropped = producer === "loop";
					expect({
						ran: calls.length > callsBefore,
						prompt: recordedInput(target, LOOP_PROMPT).length,
						carried: occurrences(calls.slice(callsBefore).flat(), "use tabs") > 0,
						...steerState(target),
					}).toEqual({
						ran: !dropped,
						prompt: dropped ? 0 : 1,
						carried: released,
						queued: released ? [] : ["use tabs"],
						recorded: released ? 1 : 0,
					});

					await target.prompt("next", { origin: "outside" });
					await target.waitForIdle();
					expect(occurrences(calls.at(-1) ?? [], "use tabs")).toBe(1);
					expect(steerState(target)).toEqual({ queued: [], recorded: 1 });
					if (dropped) expect(occurrences(calls.at(-1) ?? [], LOOP_PROMPT)).toBe(0);
				} finally {
					mode.stop();
				}
			});
		});
	});

	describe("queue hold release ownership", () => {
		const failures = [
			{ label: "Error", value: new Error("old queue attempt failed") },
			{ label: "string", value: "old queue attempt failed" },
			{ label: "undefined", value: undefined },
		];
		const orders: ("before" | "after")[] = ["before", "after"];
		const rows = failures.flatMap(failure => orders.map(order => ({ ...failure, order })));

		/** Deliveries, not provider history replays: a retained input must enter the transcript exactly once. */
		function deliveredTexts(target: AgentSession): string[] {
			return userTexts(target.messages);
		}

		it.each(rows)(
			"does not let an idle pre-run drain's late $label refusal undo explicit release $order settlement",
			async ({ value, order }) => {
				const target = createSession(
					[{ content: ["seed"] }, { content: ["drained"] }, { content: ["checked"] }],
					"all",
					undefined,
					{ settings: { "retry.usageAwareFallback": true } },
				);
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockResolvedValue(false);
				await target.prompt("seed", { origin: "outside" });
				const entered = Promise.withResolvers<void>();
				const settle = Promise.withResolvers<void>();
				let attempts = 0;
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
					async (_signal, _confirmer, onDenial) => {
						if (++attempts !== 1) return false;
						onDenial?.(value);
						entered.resolve();
						await settle.promise;
						throw value;
					},
				);
				await target.followUp("old cohort", undefined, { origin: "outside" });
				try {
					await entered.promise;
					// The idle scheduler's usage check has refused before Agent opens a run; its onError is still pending.
					expect(target.agent.state.isStreaming).toBe(false);
					if (order === "before") await target.followUp("explicit release", undefined, { origin: "outside" });
					settle.resolve();
					await target.waitForIdle();
					if (order === "after") {
						expect({ attempts, queued: target.getQueuedMessages().followUp }).toEqual({
							attempts: 1,
							queued: ["old cohort"],
						});
						await target.followUp("explicit release", undefined, { origin: "outside" });
						await target.waitForIdle();
					}
					const delivered = deliveredTexts(target);
					expect({
						queued: target.getQueuedMessages().followUp,
						old: delivered.filter(text => text === "old cohort").length,
						explicit: delivered.filter(text => text === "explicit release").length,
					}).toEqual({ queued: [], old: 1, explicit: 1 });
					await target.prompt("check transcript", { origin: "outside" });
					expect(deliveredTexts(target).filter(text => text === "old cohort")).toHaveLength(1);
				} finally {
					settle.resolve();
				}
			},
		);

		it.each(rows)(
			"does not let queued usage preflight's late $label error undo explicit release $order settlement",
			async ({ value, order }) => {
				const opened = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<void>();
				const entered = Promise.withResolvers<void>();
				const settle = Promise.withResolvers<void>();
				let armed = false;
				let failures = 0;
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
					if (!armed) return false;
					armed = false;
					failures++;
					entered.resolve();
					await settle.promise;
					throw value;
				});
				let first = true;
				const mock = createMockModel({
					handler: async () => {
						if (first) {
							first = false;
							opened.resolve();
							await answer.promise;
						}
						return { content: ["answered"] };
					},
				});
				const target = createSession([], "all", mock.stream, { settings: { "retry.usageAwareFallback": true } });
				const running = target.prompt("running task", { origin: "outside" });
				try {
					await opened.promise;
					await target.followUp("old cohort", undefined, { origin: "outside" });
					armed = true;
					answer.resolve();
					await entered.promise;
					if (order === "before") await target.followUp("explicit release", undefined, { origin: "outside" });
					settle.resolve();
					await running;
					await target.waitForIdle();
					if (order === "after") {
						// An ordinary error still holds its own cohort rather than spinning the idle drain.
						expect({ failures, queued: target.getQueuedMessages().followUp }).toEqual({
							failures: 1,
							queued: ["old cohort"],
						});
						await target.followUp("explicit release", undefined, { origin: "outside" });
						await target.waitForIdle();
					}
					const delivered = deliveredTexts(target);
					expect({
						queued: target.getQueuedMessages().followUp,
						old: delivered.filter(text => text === "old cohort").length,
						explicit: delivered.filter(text => text === "explicit release").length,
					}).toEqual({ queued: [], old: 1, explicit: 1 });
				} finally {
					answer.resolve();
					settle.resolve();
					await running;
				}
			},
		);

		it.each(failures)(
			"does not let an older successful usage preflight clear a newer $label error hold",
			async ({ value }) => {
				const target = createSession(
					[{ content: ["seed"] }, { content: ["drained"] }, { content: ["answered"] }],
					"all",
					undefined,
					{ settings: { "retry.usageAwareFallback": true } },
				);
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockResolvedValue(false);
				await target.prompt("seed", { origin: "outside" });
				const entered = Promise.withResolvers<void>();
				const allowOld = Promise.withResolvers<void>();
				let checks = 0;
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
					if (++checks === 1) {
						entered.resolve();
						await allowOld.promise;
					} else if (checks === 2) {
						throw value;
					}
					return false;
				});
				await target.followUp("old cohort", undefined, { origin: "outside" });
				try {
					await entered.promise;
					await target.followUp("explicit release", undefined, { origin: "outside" });
					// The scheduled check has not claimed Agent yet. This independent run's before-model error
					// installs a newer ordinary-error hold, which the older healthy answer must not clear.
					await target.agent.prompt("independent request");
					allowOld.resolve();
					await target.waitForIdle();
					expect({
						queued: target.getQueuedMessages().followUp,
						delivered: deliveredTexts(target).filter(
							text => text === "old cohort" || text === "explicit release",
						),
					}).toEqual({ queued: ["old cohort", "explicit release"], delivered: [] });

					await target.followUp("release newer hold", undefined, { origin: "outside" });
					await target.waitForIdle();
					const delivered = deliveredTexts(target);
					expect({
						queued: target.getQueuedMessages().followUp,
						old: delivered.filter(text => text === "old cohort").length,
						explicit: delivered.filter(text => text === "explicit release").length,
					}).toEqual({ queued: [], old: 1, explicit: 1 });
				} finally {
					allowOld.resolve();
				}
			},
		);

		it.each(rows)(
			"does not let before-model usage preflight's late $label error undo explicit release $order settlement",
			async ({ value, order }) => {
				const probe = gatedProbe();
				const entered = Promise.withResolvers<void>();
				const settle = Promise.withResolvers<void>();
				let armed = false;
				let failures = 0;
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
					if (!armed) return false;
					armed = false;
					failures++;
					entered.resolve();
					await settle.promise;
					throw value;
				});
				const target = createSession(
					[
						{ content: [{ type: "toolCall", id: "probe", name: "probe", arguments: {} }], stopReason: "toolUse" },
						{ content: ["drained"] },
						{ content: ["answered"] },
					],
					"all",
					undefined,
					{ tools: [probe.tool], settings: { "retry.usageAwareFallback": true } },
				);
				const running = target.prompt("running task", { origin: "outside" });
				try {
					await probe.firstRunStarted;
					await target.followUp("old cohort", undefined, { origin: "outside" });
					armed = true;
					probe.releaseFirstRun();
					// Follow-ups wait while the tool loop asks for its next model response; this is step 4,
					// not the before-dequeue check exercised by the preceding regression.
					await entered.promise;
					if (order === "before") await target.followUp("explicit release", undefined, { origin: "outside" });
					settle.resolve();
					await running;
					await target.waitForIdle();
					if (order === "after") {
						expect({ failures, queued: target.getQueuedMessages().followUp }).toEqual({
							failures: 1,
							queued: ["old cohort"],
						});
						await target.followUp("explicit release", undefined, { origin: "outside" });
						await target.waitForIdle();
					}
					const delivered = deliveredTexts(target);
					expect({
						queued: target.getQueuedMessages().followUp,
						old: delivered.filter(text => text === "old cohort").length,
						explicit: delivered.filter(text => text === "explicit release").length,
					}).toEqual({ queued: [], old: 1, explicit: 1 });
				} finally {
					probe.releaseFirstRun();
					settle.resolve();
					await running;
				}
			},
		);

		it.each(orders)("does not restore a parked IRC queue hold after explicit release %s restoration", async order => {
			const opened = Promise.withResolvers<void>();
			const finishWake = Promise.withResolvers<void>();
			let calls = 0;
			const mock = createMockModel({
				handler: async () => {
					if (++calls === 2) {
						opened.resolve();
						await finishWake.promise;
					}
					return { content: ["answered"] };
				},
			});
			const target = createSession([], "all", mock.stream);
			await target.prompt("seed", { origin: "outside" });
			const prepare = target.agent.prepareQueuedMessages;
			if (!prepare) throw new Error("Expected queued preparation");
			let attempts = 0;
			target.agent.prepareQueuedMessages = async (...args) => {
				if (++attempts === 1) throw new Error("ordinary preparation failure");
				return prepare(...args);
			};
			await target.followUp("parked old cohort", undefined, { origin: "outside" });
			await target.waitForIdle();
			expect({ attempts, queued: target.getQueuedMessages().followUp }).toEqual({
				attempts: 1,
				queued: ["parked old cohort"],
			});
			target.suppressAutoResumeUntilPrompt();
			const waking = target.deliverIrcMessage({
				id: "epoch-wake",
				from: "peer",
				to: MAIN_AGENT_ID,
				body: "unrelated wake",
				ts: Date.now(),
			});
			try {
				await opened.promise;
				expect(target.heldQueuedMessages).toHaveLength(1);
				if (order === "before") await target.followUp("explicit release", undefined, { origin: "outside" });
				finishWake.resolve();
				await waking;
				await target.waitForIdle();
				if (order === "after") {
					expect(target.getQueuedMessages().followUp).toEqual(["parked old cohort"]);
					await target.followUp("explicit release", undefined, { origin: "outside" });
					await target.waitForIdle();
				}
				const delivered = deliveredTexts(target);
				expect({
					queued: target.getQueuedMessages().followUp,
					held: target.heldQueuedMessages.size,
					old: delivered.filter(text => text === "parked old cohort").length,
					explicit: delivered.filter(text => text === "explicit release").length,
				}).toEqual({ queued: [], held: 0, old: 1, explicit: 1 });
			} finally {
				finishWake.resolve();
				await waking;
			}
		});
	});
});
