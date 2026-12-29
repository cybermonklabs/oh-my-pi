import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	ExtensionRunner,
	loadExtensionFromFactory,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { MaintenanceBusyError, MaintenanceRefusedError } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionHandoff } from "@oh-my-pi/pi-coding-agent/session/session-handoff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

import {
	cfgCompactionAutoContinue,
	cfgCompactionEnabled,
	cfgCompactionHandoffSaveToDisk,
	cfgCompactionMethodOrder,
	cfgCompactionThresholdPercent,
	cfgContextPromotionEnabled,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

const HANDOFF_SECRET = "HANDOFF_SECRET_TOKEN_12345";
const UNRENDERABLE_SNAPCOMPACT_TEXT = "\uE000\uE001\uE002\uE003\uE004\uE005\uE006\uE007\uE008\uE009";

describe("AgentSession handoff", () => {
	// Immutable across the whole file: the model registry's synchronous bundled-model
	// load dominates per-test setup (~100ms each), and the auth store + bundled model
	// never change. Build them once. Per-test mutable state (session, session file,
	// emitted events) is rebuilt in beforeEach.
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;

	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let events: AgentSessionEvent[];
	let obfuscator: SecretObfuscator;

	/** Drain post-turn maintenance deterministically for negative tests (those proving
	 *  maintenance did NOT run, where there is no positive signal to poll on). Post-turn
	 *  work is scheduled fire-and-forget: a single event-loop turn lets the handler run to
	 *  its decision and register any compaction pass as a tracked post-prompt task, then
	 *  `waitForIdle()` drains that task to completion. */
	async function drainMaintenance(): Promise<void> {
		await Bun.sleep(0);
		await session.waitForIdle();
	}

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-handoff-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);

		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) {
			throw new Error("Expected built-in anthropic model to exist");
		}
		model = bundled;
	});

	afterAll(async () => {
		authStorage.close();
		try {
			await sharedDir.remove();
		} catch {}
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-handoff-");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];
		obfuscator = new SecretObfuscator([{ type: "plain", content: HANDOFF_SECRET }]);

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			convertToLlm: compactionModule.defaultConvertToLlm,
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			modelRegistry,
			obfuscator,
		});

		session.subscribe(event => {
			events.push(event);
		});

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
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		try {
			await tempDir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

	it("commits a handoff document as an in-place compaction", async () => {
		const handoffText = "## Goal\nContinue from here";
		const previousSessionFile = session.sessionFile;
		const previousSessionId = session.sessionId;
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue(handoffText);

		const result = await session.handoff();
		await drainMaintenance();

		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(result?.document).toBe(handoffText);
		expect(session.sessionFile).toBe(previousSessionFile);
		expect(session.sessionId).toBe(previousSessionId);
		const compaction = sessionManager.getBranch().at(-1);
		expect(compaction).toMatchObject({ type: "compaction" });
		if (compaction?.type !== "compaction") throw new Error("Expected handoff compaction entry");
		expect(compaction.summary).toContain(handoffText);
		expect(session.agent.state.messages.some(message => message.role === "compactionSummary")).toBe(true);
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
	});

	it("dispatches a prompt only after manual handoff commits its compaction", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		const mock = createMockModel({ responses: [{ content: ["post-handoff answer"] }] });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		const enteredAdmission = Promise.withResolvers<void>();
		let admissionSettled = false;
		const waitForCleanup = SessionMaintenance.prototype.waitForMaintenanceCleanup;
		vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(
			function (this: SessionMaintenance) {
				const waiting = waitForCleanup.call(this);
				enteredAdmission.resolve();
				void waiting.then(() => {
					admissionSettled = true;
				});
				return waiting;
			},
		);
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
			started.resolve();
			return finish.promise;
		});

		const handoff = session.handoff();
		expect(session.isCompacting).toBe(true);
		await started.promise;
		const prompt = session.prompt("next task");
		await enteredAdmission.promise;
		await Promise.resolve();
		await Promise.resolve();
		expect(admissionSettled).toBe(false);
		expect(session.isStreaming).toBe(false);
		expect(mock.calls).toHaveLength(0);

		finish.resolve("## Goal\nContinue from handoff");
		await handoff;
		await prompt;
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]?.context)).toContain("Continue from handoff");
	});

	/** Holds the manual handoff at a step before generation: `apply` settles the stored prompt, `load` reads the entries
	 *  before the newest compaction's cut. `entered` resolves when the handoff reaches the step; `release` lets the
	 *  step finish, `fail` makes it reject; `awaited` is the step's promise, the one the handoff awaits. */
	function holdHandoffBeforeGeneration(step: "apply" | "load"): {
		entered: Promise<void>;
		release: () => void;
		fail: (error: Error) => void;
		awaited: () => Promise<void>;
	} {
		const held = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		let awaited: Promise<void> | undefined;
		if (step === "apply") {
			const apply = session.applyPendingPrompt.bind(session);
			vi.spyOn(session, "applyPendingPrompt").mockImplementation(label => {
				if (label !== "stored prompt handoff") return apply(label);
				entered.resolve();
				awaited = held.promise.then(() => apply(label));
				return awaited;
			});
		} else {
			let loaded = false;
			vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => loaded);
			vi.spyOn(sessionManager, "loadHistory").mockImplementation(() => {
				entered.resolve();
				awaited = held.promise.then(() => {
					loaded = true;
				});
				return awaited;
			});
		}
		return {
			entered: entered.promise,
			release: () => held.resolve(),
			fail: error => held.reject(error),
			awaited: () => {
				if (!awaited) throw new Error("The handoff has not reached the held step");
				return awaited;
			},
		};
	}

	/** Waits until the handoff reaches the held step; a handoff that settles first never reached it. */
	async function reachedBeforeSettling(entered: Promise<void>, handoff: Promise<unknown>): Promise<void> {
		await Promise.race([
			entered,
			handoff.then(() => {
				throw new Error("The handoff settled without reaching the held step");
			}),
		]);
	}

	const PRE_GENERATION_STEPS = [
		["applies the stored prompt", "apply"],
		["loads the history before the cut", "load"],
	] as const;

	it.each(PRE_GENERATION_STEPS)("holds a prompt submitted while a manual handoff %s", async (_name, step) => {
		const mock = createMockModel({ responses: [{ content: ["post-handoff answer"] }] });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		const enteredAdmission = Promise.withResolvers<void>();
		let admissionSettled = false;
		const waitForCleanup = SessionMaintenance.prototype.waitForMaintenanceCleanup;
		vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(
			function (this: SessionMaintenance) {
				const waiting = waitForCleanup.call(this);
				enteredAdmission.resolve();
				void waiting.then(() => {
					admissionSettled = true;
				});
				return waiting;
			},
		);
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
		const { entered, release } = holdHandoffBeforeGeneration(step);

		const handoff = session.handoff();
		const compacting = session.isCompacting;
		let parked = false;
		let prompt = Promise.resolve(false);
		try {
			await reachedBeforeSettling(entered, handoff);
			prompt = session.prompt("next task");
			await enteredAdmission.promise;
			await Promise.resolve();
			await Promise.resolve();
			parked = !admissionSettled;
		} finally {
			release();
		}
		await handoff;
		await prompt;

		expect({ compacting, parked }).toEqual({ compacting: true, parked: true });
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]?.context)).toContain("Continue from handoff");
	});

	it.each(PRE_GENERATION_STEPS)("cancels a manual handoff aborted while it %s", async (_name, step) => {
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from handoff");
		const { entered, release } = holdHandoffBeforeGeneration(step);

		const handoff = session.handoff();
		const compacting = session.isCompacting;
		try {
			await reachedBeforeSettling(entered, handoff);
			session.abortCompaction();
		} finally {
			release();
		}
		const outcome = await handoff.then(
			() => "committed",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		expect({ compacting, outcome }).toEqual({ compacting: true, outcome: "Handoff cancelled" });
		expect(generateHandoffSpy).not.toHaveBeenCalled();
		expect(session.isCompacting).toBe(false);
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
	});

	it.each(PRE_GENERATION_STEPS)(
		"surfaces the harness reason for a handoff aborted while it %s",
		async (_name, step) => {
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release } = holdHandoffBeforeGeneration(step);

			const handoff = session.handoff();
			let aborting: Promise<unknown> = Promise.resolve();
			try {
				await reachedBeforeSettling(entered, handoff);
				aborting = session.abort({ reason: "Harness stopped the session" });
			} finally {
				release();
			}
			await aborting;

			await expect(handoff).rejects.toThrow("Harness stopped the session");
			expect(generateHandoffSpy).not.toHaveBeenCalled();
			expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		},
	);

	it.each(PRE_GENERATION_STEPS)(
		"cancels a handoff aborted just after it %s, before its generation",
		async (_name, step) => {
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release, awaited } = holdHandoffBeforeGeneration(step);

			const handoff = session.handoff();
			let aborting: Promise<unknown> = Promise.resolve();
			try {
				await reachedBeforeSettling(entered, handoff);
				// Queued on the step's promise after the handoff's own await: it runs as soon as the handoff has gone on.
				void awaited().then(() => {
					aborting = session.abort({ reason: "Harness stopped the session" });
				});
			} finally {
				release();
			}

			await expect(handoff).rejects.toThrow("Harness stopped the session");
			await aborting;
			// A request that went out despite the abort would carry a live signal.
			expect(generateHandoffSpy.mock.calls.every(call => call[2]?.streamOptions?.signal?.aborted === true)).toBe(
				true,
			);
			expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		},
	);

	it.each(PRE_GENERATION_STEPS)(
		"reports the abort over a failed step when a handoff aborted while it %s",
		async (_name, step) => {
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release, fail } = holdHandoffBeforeGeneration(step);

			const handoff = session.handoff();
			let aborting: Promise<unknown> = Promise.resolve();
			try {
				await reachedBeforeSettling(entered, handoff);
				aborting = session.abort({ reason: "Harness stopped the session" });
				fail(new Error("stored range unreadable"));
			} finally {
				release();
			}
			await aborting;

			await expect(handoff).rejects.toThrow("Harness stopped the session");
			expect(generateHandoffSpy).not.toHaveBeenCalled();
		},
	);

	it.each(PRE_GENERATION_STEPS)("reports a failure of the step while a handoff %s", async (_name, step) => {
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from handoff");
		const { entered, release, fail } = holdHandoffBeforeGeneration(step);

		const handoff = session.handoff();
		try {
			await reachedBeforeSettling(entered, handoff);
			fail(new Error("stored range unreadable"));
		} finally {
			release();
		}

		await expect(handoff).rejects.toThrow("stored range unreadable");
		expect(generateHandoffSpy).not.toHaveBeenCalled();
		expect(session.isCompacting).toBe(false);
	});

	it.each(PRE_GENERATION_STEPS)(
		"ends a handoff whose caller's signal aborts while it %s, before the step settles",
		async (_name, step) => {
			const generate = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from handoff");
			const { entered, release } = holdHandoffBeforeGeneration(step);
			const caller = new AbortController();

			const handoff = session.handoff(undefined, { signal: caller.signal });
			const outcome = handoff.then(
				() => "committed",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			let settledWhileHeld = false;
			let compactingAfter = true;
			try {
				await reachedBeforeSettling(entered, handoff);
				caller.abort(new Error("caller stopped"));
				let done = false;
				void outcome.then(() => {
					done = true;
				});
				for (let turn = 0; turn < 50 && !done; turn++) await Promise.resolve();
				settledWhileHeld = done;
				compactingAfter = session.isCompacting;
			} finally {
				release();
			}

			expect({ settledWhileHeld, compactingAfter, outcome: await outcome }).toEqual({
				settledWhileHeld: true,
				compactingAfter: false,
				outcome: "caller stopped",
			});
			expect(generate).not.toHaveBeenCalled();
		},
	);

	const AFTER_GENERATION_CANCELS = [
		["Esc", "esc"],
		["the session starting to dispose", "dispose"],
		["the caller's signal", "caller"],
		["a session abort", "abort"],
		["abortHandoff", "abortHandoff"],
	] as const;

	it.each(AFTER_GENERATION_CANCELS)(
		"does not commit a handoff cancelled by %s after its document came back",
		async (_name, how) => {
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
			const caller = new AbortController();
			const generate = SessionHandoff.prototype.generateDocument;
			vi.spyOn(SessionHandoff.prototype, "generateDocument").mockImplementation(async function (
				this: SessionHandoff,
				...args: Parameters<SessionHandoff["generateDocument"]>
			) {
				const result = await generate.apply(this, args);
				// The generation has cleared its own controller; the handoff has not resumed yet.
				if (how === "esc") session.abortCompaction();
				else if (how === "dispose") session.beginDispose();
				else if (how === "abort") void session.abort({ reason: "Harness stopped the session" });
				else if (how === "abortHandoff") session.abortHandoff();
				else caller.abort(new Error("caller stopped"));
				return result;
			});

			const outcome = await session
				.handoff(undefined, how === "caller" ? { signal: caller.signal } : undefined)
				.then(
					() => "committed",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);

			expect(outcome).toBe(
				how === "caller" ? "caller stopped" : how === "abort" ? "Harness stopped the session" : "Handoff cancelled",
			);
			expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		},
	);

	it("refuses a pre-aborted compact before it touches the live turn", async () => {
		const started = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				started.resolve();
				await answer.promise;
				return { content: ["live answer"] };
			},
		});
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		const prompting = session.prompt("live prompt");
		await started.promise;
		const eventsBefore = events.length;
		const caller = new AbortController();
		caller.abort("caller stopped");

		const outcome = await session.compact(undefined, { signal: caller.signal }).then(
			() => "compacted",
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
		const streamingAfter = session.agent.state.isStreaming;
		const eventsDuring = events.slice(eventsBefore).map(event => event.type);
		answer.resolve();
		await prompting;

		expect({ outcome, streamingAfter }).toEqual({ outcome: "CompactionCancelledError", streamingAfter: true });
		expect(eventsDuring).not.toContain("manual_compaction_start");
		const last = sessionManager.getBranch().at(-1);
		expect(last?.type === "message" && last.message.role === "assistant" && last.message.stopReason).toBe("stop");
	});

	it.each(["compact", "handoff"] as const)(
		"refuses every second manual pass while a %s holds the session, before any side effect",
		async holder => {
			cfgCompactionMethodOrder.set(session.settings, ["soft"]);
			const holding = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				holding.resolve();
				await finish.promise;
				return {
					summary: "held summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
				holding.resolve();
				await finish.promise;
				return "## Goal\nContinue from handoff";
			});
			const first = holder === "compact" ? session.compact() : session.handoff();
			await holding.promise;
			const eventsBefore = events.length;

			const refusals: unknown[] = [];
			for (const second of [() => session.compact(), () => session.handoff()]) {
				refusals.push(
					await second().then(
						() => undefined,
						(error: unknown) => error,
					),
				);
			}
			const eventsDuring = events.slice(eventsBefore).map(event => event.type);
			finish.resolve();
			await first;

			const expected = holder === "compact" ? "Compaction already in progress" : "A handoff is already in progress";
			expect(refusals.map(error => [error instanceof MaintenanceBusyError, (error as Error).message])).toEqual([
				[true, expected],
				[true, expected],
			]);
			expect(eventsDuring).toEqual([]);
			expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
		},
	);

	it("does not commit a manual compaction whose summary lands after the session starts to dispose", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const summarizing = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			summarizing.resolve();
			await finish.promise;
			return {
				summary: "late summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});

		const compaction = session.compact().then(
			() => "committed",
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
		await summarizing.promise;
		// A teardown that awaits other work (a draft save) between `beginDispose()` and `dispose()`.
		session.beginDispose();
		finish.resolve();

		expect(await compaction).toBe("CompactionCancelledError");
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
	});

	it("does not commit a manual handoff whose document lands after the session starts to dispose", async () => {
		const generating = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
			generating.resolve();
			return finish.promise;
		});

		const handoff = session.handoff().then(
			() => "committed",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await generating.promise;
		session.beginDispose();
		finish.resolve("## Goal\nContinue from handoff");

		expect(await handoff).toBe("Handoff cancelled");
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
	});

	it("stops the handoff generation itself when the session starts to dispose, before any teardown", async () => {
		const generating = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<string>();
		let generationSignal: AbortSignal | undefined;
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async (_context, _model, options) => {
			// The request the provider would have open: it ends only when its own signal aborts.
			const signal = options?.streamOptions?.signal;
			if (!signal) throw new Error("the generation got no signal");
			generationSignal = signal;
			const ended = new Promise<never>((_resolve, reject) => {
				signal.addEventListener(
					"abort",
					() => {
						const reason = signal.reason;
						aborted.resolve(reason instanceof Error ? reason.message : String(reason));
						reject(new Error("Handoff cancelled"));
					},
					{ once: true },
				);
			});
			generating.resolve();
			return await ended;
		});

		const handoff = session.handoff().then(
			() => "committed",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await generating.promise;
		expect(generationSignal?.aborted).toBe(false);
		// Disposal must reach the request in flight, not only the guard that refuses its result:
		// a generation nobody aborted keeps the provider call open after the session is gone.
		session.beginDispose();

		// A generation nobody aborted never settles, so the wait is bounded: "still running" is the failure.
		const reached = await Promise.race([
			aborted.promise,
			(async () => {
				for (let turn = 0; turn < 50 && !generationSignal?.aborted; turn++) await Bun.sleep(1);
				return generationSignal?.aborted ? await aborted.promise : "still running";
			})(),
		]);
		expect(reached).toBe("Handoff cancelled");
		expect(await handoff).toBe("Handoff cancelled");
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
	});

	const LATE_SUMMARY_CANCELS = [
		["Esc", "esc"],
		["a session abort", "abort"],
		["the caller's signal", "caller"],
		["the session starting to dispose", "dispose"],
	] as const;

	it.each(LATE_SUMMARY_CANCELS)(
		"does not commit a manual compaction whose summary lands after %s",
		async (_name, how) => {
			cfgCompactionMethodOrder.set(session.settings, ["soft"]);
			const summarizing = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				summarizing.resolve();
				await finish.promise;
				return {
					summary: "late summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});
			const caller = new AbortController();

			const compaction = session.compact(undefined, how === "caller" ? { signal: caller.signal } : undefined).then(
				() => "committed",
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
			await summarizing.promise;
			let aborting: Promise<unknown> = Promise.resolve();
			if (how === "esc") session.abortCompaction();
			else if (how === "abort") aborting = session.abort({ reason: "Harness stopped the session" });
			else if (how === "caller") caller.abort(new Error("caller stopped"));
			else session.beginDispose();
			finish.resolve();
			await aborting;

			expect(await compaction).toBe("CompactionCancelledError");
			expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
			expect(session.currentManualPass).toBeUndefined();
		},
	);

	it("leaves nothing held after a compaction its caller's record could not run (focus with snapcompact)", async () => {
		const mock = createMockModel({ responses: [{ content: ["prompt answer"] }] });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const summarizer = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "next summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		// The interactive extension `ctx.compact({ mode: "snapcompact", customInstructions })` path: the record is
		// taken at dispatch, the session refuses the focus before claiming it, and the caller's `finally` frees it.
		const pass = session.beginManualPass("compact", "extension", { releaseOwner: "record" });
		let refusal = "";
		try {
			refusal = await session.compact("focus", { mode: "snapcompact", pass }).then(
				() => "compacted",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
		} finally {
			pass.abandonIfUnclaimed();
		}
		const after = { held: session.currentManualPass, compacting: session.isCompacting, outcome: pass.outcome };
		await session.prompt("next prompt");
		await session.compact();

		expect(refusal).toBe("/compact snapcompact does not take focus instructions.");
		expect(after).toEqual({ held: undefined, compacting: false, outcome: "cancelled" });
		expect(mock.calls).toHaveLength(1);
		expect(summarizer).toHaveBeenCalledTimes(1);
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
		await expect(session.compact(undefined, { pass })).rejects.toThrow("Stale maintenance pass");
	});

	it("leaves the live turn running when a record is cancelled before its body claims it", async () => {
		const started = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				started.resolve();
				await answer.promise;
				return { content: ["live answer"] };
			},
		});
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		const prompting = session.prompt("live prompt");
		await started.promise;
		const eventsBefore = events.length;
		// The terminal took the record (plan approval) and is still awaiting the plan exit when Esc lands.
		const pass = session.beginManualPass("compact", "terminal");
		session.abortCompaction();
		const afterEsc = {
			held: session.currentManualPass,
			outcome: pass.outcome,
			streaming: session.agent.state.isStreaming,
		};

		const outcome = await session.compact(undefined, { pass }).then(
			() => "compacted",
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
		pass.abandonIfUnclaimed();
		const streamingAfterClaim = session.agent.state.isStreaming;
		const eventsDuring = events.slice(eventsBefore).map(event => event.type);
		answer.resolve();
		await prompting;

		expect(afterEsc).toEqual({ held: undefined, outcome: "cancelled", streaming: true });
		expect({ outcome, streamingAfterClaim }).toEqual({
			outcome: "CompactionCancelledError",
			streamingAfterClaim: true,
		});
		expect(eventsDuring).not.toContain("manual_compaction_start");
	});

	it("commits a compaction started during a live turn and resumes that turn on the new history", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		// The session's isolated settings turn auto-continue off: an override wins over them.
		cfgCompactionAutoContinue.override(session.settings, true);
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "summary of the live turn",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const started = Promise.withResolvers<void>();
		let requests = 0;
		const mock = createMockModel({
			handler: async () => {
				requests++;
				if (requests === 1) {
					started.resolve();
					// Held until the compaction's own unwind of the turn aborts it.
					return { content: ["cut off"], delayMs: 60_000 };
				}
				return { content: ["resumed answer"] };
			},
		});
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		const prompting = session.prompt("long task");
		await started.promise;

		await session.compact();
		await prompting;
		await session.waitForIdle();

		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]?.context)).toContain("summary of the live turn");
	});

	it("ends a compaction cancelled while its unwind of the live turn is held before the stored prompt, and sends the replacement once after reconnect", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const summarizer = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		// The unwind's last step: the old turn's abort runs to its end before the compaction reads its record.
		const unwinding = Promise.withResolvers<void>();
		const finishUnwind = Promise.withResolvers<void>();
		let unwound = false;
		const onTaskAborted = session.goalRuntime.onTaskAborted.bind(session.goalRuntime);
		vi.spyOn(session.goalRuntime, "onTaskAborted").mockImplementation(async options => {
			unwinding.resolve();
			await finishUnwind.promise;
			unwound = true;
			return onTaskAborted(options);
		});
		const apply = session.applyPendingPrompt.bind(session);
		const compactApplies: string[] = [];
		vi.spyOn(session, "applyPendingPrompt").mockImplementation(label => {
			if (label === "stored prompt compact") compactApplies.push(label);
			return apply(label);
		});
		const sentAfterUnwind: boolean[] = [];
		const mock = createMockModel({
			handler: async () => {
				sentAfterUnwind.push(unwound);
				return { content: ["replacement answer"] };
			},
		});
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";

		const compaction = session.compact().then(
			() => "compacted",
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
		await unwinding.promise;
		const replacement = session.prompt("replacement message");
		await Promise.resolve();
		session.abortCompaction();
		finishUnwind.resolve();
		const outcome = await compaction;
		await replacement;
		await session.waitForIdle();

		expect(outcome).toBe("CompactionCancelledError");
		expect(compactApplies).toEqual([]);
		expect(summarizer).not.toHaveBeenCalled();
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		expect(sentAfterUnwind).toEqual([true]);
		// Sent on a reconnected session: the replacement turn is in the journal.
		const journal = sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" ? [JSON.stringify(entry.message)] : []));
		expect(journal.filter(content => content.includes("replacement message"))).toHaveLength(1);
		expect(journal.filter(content => content.includes("replacement answer"))).toHaveLength(1);
	});

	it("refuses every entry point while a record is held, and a disposed session, before any side effect", async () => {
		const started = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				started.resolve();
				await answer.promise;
				return { content: ["live answer"] };
			},
		});
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		const prompting = session.prompt("live prompt");
		await started.promise;
		const holder = session.beginManualPass("compact", "terminal");
		const eventsBefore = events.length;

		const refusals: unknown[] = [];
		for (const attempt of [
			() => session.beginManualPass("compact", "sdk"),
			() => session.beginManualPass("handoff", "rpc"),
			() => session.beginManualPass("compact", "extension"),
			() => session.beginManualPass("handoff", "rpc-slash"),
		]) {
			try {
				attempt();
				refusals.push(undefined);
			} catch (error) {
				refusals.push(error);
			}
		}
		for (const attempt of [() => session.compact(), () => session.handoff()]) {
			refusals.push(
				await attempt().then(
					() => undefined,
					(error: unknown) => error,
				),
			);
		}
		const streamingAfter = session.agent.state.isStreaming;
		// The live prompt's own message events can still arrive; a refusal emits no maintenance or queue event.
		const eventsDuring = events
			.slice(eventsBefore)
			.map(event => event.type)
			.filter(type => !type.startsWith("message_"));
		holder.abandonIfUnclaimed();
		answer.resolve();
		await prompting;
		session.beginDispose();
		let disposedRefusal: unknown;
		try {
			session.beginManualPass("compact", "sdk");
		} catch (error) {
			disposedRefusal = error;
		}

		expect(
			refusals.map(error => [error instanceof MaintenanceBusyError, error instanceof Error ? error.message : error]),
		).toEqual(Array.from({ length: 6 }, () => [true, "Compaction already in progress"]));
		expect({ streamingAfter, eventsDuring }).toEqual({ streamingAfter: true, eventsDuring: [] });
		expect(disposedRefusal).toBeInstanceOf(MaintenanceRefusedError);
		expect((disposedRefusal as Error).message).toBe("Session disposed");
	});

	it("stops an idle compaction still reading the history before the cut, and hands off", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "idle summary",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from handoff");
		const reading = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		let loaded = false;
		vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => loaded);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
			reading.resolve();
			await held.promise;
			loaded = true;
		});

		const idle = session.runIdleCompaction();
		let handoff = Promise.resolve("not submitted");
		let idleStopped = false;
		try {
			await reading.promise;
			handoff = session.handoff().then(
				() => "committed",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			// The idle pass has shown nothing yet: the handoff ends it while its read is still held.
			void idle.then(() => {
				idleStopped = true;
			});
			for (let turn = 0; turn < 50 && !idleStopped; turn++) await Promise.resolve();
		} finally {
			held.resolve();
		}
		await idle;

		expect({ idleStopped, handoff: await handoff }).toEqual({ idleStopped: true, handoff: "committed" });
		expect(compactSpy).not.toHaveBeenCalled();
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
	});

	it("releases a waiting prompt when manual handoff fails", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		const mock = createMockModel({ responses: [{ content: ["resumed answer"] }] });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
			started.resolve();
			return finish.promise;
		});

		const handoff = session.handoff();
		await started.promise;
		const prompt = session.prompt("continue after failure");
		finish.reject(new Error("summary request failed"));
		await expect(handoff).rejects.toThrow("summary request failed");
		await prompt;

		expect(session.isCompacting).toBe(false);
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		expect(mock.calls).toHaveLength(1);
	});

	it("runs handoff generation through the configured side stream function", async () => {
		const handoffText = "## Goal\nContinue via side stream";
		let sideStreamCalls = 0;
		let capturedSideSessionId: string | undefined;
		const sideStreamFn: StreamFn = (requestModel, _context, options) => {
			sideStreamCalls++;
			capturedSideSessionId = options?.sessionId;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: handoffText }],
					api: requestModel.api,
					provider: requestModel.provider,
					model: requestModel.id,
					stopReason: "stop",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: Date.now(),
				};
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};
		await session.dispose();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		sessionManager = await SessionManager.open(sessionFile, tempDir.path());
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			modelRegistry,
			obfuscator,
			sideStreamFn,
		});
		const preHandoffSessionId = session.sessionId;

		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockImplementation(async (context, requestModel, options) => {
				expect(options.completeImpl).toBeDefined();
				const message = await options.completeImpl!(requestModel, context, options.streamOptions);
				return message.content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("\n");
			});

		const result = await session.handoff();

		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(result?.document).toBe(handoffText);
		expect(sideStreamCalls).toBe(1);
		expect(capturedSideSessionId).toStartWith(`${preHandoffSessionId}:side:`);
	});

	it("obfuscates custom instructions before generating a handoff", async () => {
		const placeholder = obfuscator.obfuscate(HANDOFF_SECRET);
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue(`## Goal\nKeep ${placeholder}`);

		const result = await session.handoff(`preserve ${HANDOFF_SECRET}`);

		const handoffCall = generateHandoffSpy.mock.calls[0];
		if (!handoffCall) throw new Error("Expected generateHandoffFromContext call");
		// Custom instructions are obfuscated, rendered into the handoff prompt, and
		// appended as the trailing context message — the raw secret never reaches
		// the provider.
		const trailing = handoffCall[0].messages.at(-1);
		const trailingText =
			typeof trailing?.content === "string"
				? trailing.content
				: (trailing?.content ?? []).map(block => (block.type === "text" ? block.text : "")).join("");
		expect(trailingText).toContain(`preserve ${placeholder}`);
		expect(trailingText).not.toContain(HANDOFF_SECRET);
		expect(result?.document).toContain(HANDOFF_SECRET);
		expect(result?.document).not.toContain(placeholder);
	});

	it("obfuscates the previous compaction summary but preserves opaque replay data", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const placeholder = obfuscator.obfuscate(HANDOFF_SECRET);
		const entries = sessionManager.getBranch();
		const lastEntryId = entries[entries.length - 1]?.id;
		if (!lastEntryId) throw new Error("Expected a seeded entry id");
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId: lastEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			previousSummary: `summary ${HANDOFF_SECRET}`,
			previousPreserveData: {
				openaiRemoteCompaction: {
					replacementHistory: [{ role: "user", content: `history ${HANDOFF_SECRET}` }],
				},
			},
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: compactionModule.DEFAULT_COMPACTION_SETTINGS,
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);

		const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "new summary",
			shortSummary: undefined,
			firstKeptEntryId: lastEntryId,
			tokensBefore: 100,
			details: {},
		});

		await session.compact();

		const call = compactSpy.mock.calls[0];
		if (!call) throw new Error("Expected compact call");
		expect(call[0].previousSummary).toBe(`summary ${placeholder}`);
		expect(call[0].previousSummary).not.toContain(HANDOFF_SECRET);
		// Opaque provider-replay state (encrypted_content / replacementHistory) must pass through
		// byte-identical — rewriting it would corrupt OpenAI remote-compaction replay.
		expect(call[0].previousPreserveData).toBe(fixedPreparation.previousPreserveData);
	});

	it("obfuscates migrated snapcompact archive text but preserves opaque replay data", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const placeholder = obfuscator.obfuscate(HANDOFF_SECRET);
		const entries = sessionManager.getBranch();
		const lastEntryId = entries[entries.length - 1]?.id;
		if (!lastEntryId) throw new Error("Expected a seeded entry id");
		const replaySlot = {
			replacementHistory: [{ role: "user", content: `history ${HANDOFF_SECRET}` }],
		};
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId: lastEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			previousPreserveData: {
				openaiRemoteCompaction: replaySlot,
				[snapcompact.PRESERVE_KEY]: {
					frames: [],
					totalChars: 32,
					truncatedChars: 0,
					text: `archived ${HANDOFF_SECRET}`,
					textHead: `head ${HANDOFF_SECRET}`,
					withoutThinking: {
						summary: `variant summary ${HANDOFF_SECRET}`,
						archive: { frames: [], totalChars: 16, truncatedChars: 0, text: `variant ${HANDOFF_SECRET}` },
					},
				},
			},
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: compactionModule.DEFAULT_COMPACTION_SETTINGS,
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "new summary",
			shortSummary: undefined,
			firstKeptEntryId: lastEntryId,
			tokensBefore: 100,
			details: {},
		});

		await session.compact();

		const call = compactSpy.mock.calls[0];
		if (!call) throw new Error("Expected compact call");
		const preserve = call[0].previousPreserveData;
		if (!preserve) throw new Error("Expected previousPreserveData");
		// The archive plaintext that compact() migrates into the summary prompt is
		// redacted, so the raw secret never reaches the provider.
		const archive = snapcompact.getPreservedArchive(preserve)!;
		expect(archive.text).toBe(`archived ${placeholder}`);
		expect(archive.textHead).toBe(`head ${placeholder}`);
		// So is the no-reasoning variant a Claude summarizer reads instead.
		expect(archive.withoutThinking?.summary).toBe(`variant summary ${placeholder}`);
		expect(archive.withoutThinking?.archive.text).toBe(`variant ${placeholder}`);
		expect(JSON.stringify(preserve[snapcompact.PRESERVE_KEY])).not.toContain(HANDOFF_SECRET);
		// Opaque provider-replay state stays byte-identical (same reference) — only the
		// snapcompact slot's text is rewritten.
		expect(preserve.openaiRemoteCompaction).toBe(replaySlot);
	});

	it("does not call the LLM summarizer when manual snapcompact preflight fails", async () => {
		const entries = sessionManager.getBranch();
		const lastEntryId = entries[entries.length - 1]?.id;
		if (!lastEntryId) throw new Error("Expected a seeded entry id");
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId: lastEntryId,
			messagesToSummarize: [
				{
					role: "user",
					content: [{ type: "text", text: UNRENDERABLE_SNAPCOMPACT_TEXT.repeat(100) }],
					timestamp: 1,
				},
			],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "snapcompact" },
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("429 quota exhausted"));

		await expect(session.compact(undefined, { mode: "snapcompact" })).rejects.toThrow(
			"snapcompact cannot render this conversation",
		);

		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("advances from auto snapcompact to soft compaction when local preflight rejects the transcript", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["snapcompact", "soft"]);
		const entries = sessionManager.getBranch();
		const lastEntryId = entries[entries.length - 1]?.id;
		if (!lastEntryId) throw new Error("Expected a seeded entry id");
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId: lastEntryId,
			messagesToSummarize: [
				{
					role: "user",
					content: [{ type: "text", text: UNRENDERABLE_SNAPCOMPACT_TEXT.repeat(100) }],
					timestamp: 1,
				},
			],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "snapcompact" },
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "compacted",
			shortSummary: undefined,
			firstKeptEntryId: lastEntryId,
			tokensBefore: 100,
			details: {},
		});

		await session.runIdleCompaction();

		const endEvent = events.find(
			(event): event is Extract<AgentSessionEvent, { type: "auto_compaction_end" }> =>
				event.type === "auto_compaction_end" && event.action === "context-full",
		);
		expect(compactSpy).toHaveBeenCalled();
		expect(events).toContainEqual({ type: "auto_compaction_start", reason: "idle", action: "snapcompact" });
		expect(endEvent).toMatchObject({
			type: "auto_compaction_end",
			action: "context-full",
		});
		expect(endEvent?.errorMessage).toBeUndefined();
		const downgradeNotice = events.find(
			(event): event is Extract<AgentSessionEvent, { type: "notice" }> =>
				event.type === "notice" &&
				event.source === "compaction" &&
				event.message.startsWith("snapcompact disabled: unsupported characters for selected snapcompact font"),
		);
		expect(downgradeNotice?.message).toContain("trying the next preferred compaction method.");
	});

	it("strips hook-supplied snapcompact data when persisting context-full compaction", async () => {
		const localTempDir = TempDir.createSync("@pi-context-full-preserve-data-");
		const localSessionManager = SessionManager.inMemory(localTempDir.path());
		const firstKeptEntryId = localSessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept" }],
			timestamp: Date.now(),
		});
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "context-full" },
		};
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session.compacting"),
			emit: vi.fn(async (event: { type: string }) =>
				event.type === "session.compacting"
					? {
							preserveData: {
								otherState: "keep-me",
								[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 0, truncatedChars: 0 },
							},
						}
					: undefined,
			),
			clearManagedTimers: vi.fn(),
		} as unknown as ExtensionRunner;
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "context-full summary",
			shortSummary: undefined,
			firstKeptEntryId,
			tokensBefore: 100,
			details: {},
			preserveData: { resultState: "keep-result" },
		});
		const localAgent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const localSession = new AgentSession({
			agent: localAgent,
			sessionManager: localSessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
			}),
			modelRegistry,
			extensionRunner,
		});

		try {
			await localSession.compact();
			const compactionEntry = localSessionManager.getEntries().find(entry => entry.type === "compaction");
			if (compactionEntry?.type !== "compaction") throw new Error("Expected persisted compaction entry");
			expect(compactionEntry.preserveData).toEqual({
				otherState: "keep-me",
				resultState: "keep-result",
			});
			expect(compactionEntry.preserveData).not.toHaveProperty(snapcompact.PRESERVE_KEY);
		} finally {
			await localSession.dispose();
			await localTempDir.remove();
		}
	});

	it("strips hook-supplied snapcompact data when persisting auto context-full compaction", async () => {
		const localTempDir = TempDir.createSync("@pi-auto-context-full-preserve-data-");
		const localSessionManager = SessionManager.inMemory(localTempDir.path());
		const firstKeptEntryId = localSessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept" }],
			timestamp: Date.now(),
		});
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "context-full" },
		};
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session.compacting"),
			emit: vi.fn(async (event: { type: string }) =>
				event.type === "session.compacting"
					? {
							preserveData: {
								otherState: "keep-me",
								[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 0, truncatedChars: 0 },
							},
						}
					: undefined,
			),
			clearManagedTimers: vi.fn(),
		} as unknown as ExtensionRunner;
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "auto context-full summary",
			shortSummary: undefined,
			firstKeptEntryId,
			tokensBefore: 100,
			details: {},
			preserveData: { resultState: "keep-result" },
		});
		const promptCacheKey = "inherited-parent-cache";
		const localAgent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			promptCacheKey,
		});
		const localSession = new AgentSession({
			agent: localAgent,
			sessionManager: localSessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
			}),
			modelRegistry,
			extensionRunner,
		});

		try {
			await localSession.runIdleCompaction();
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(compactSpy.mock.calls[0]?.[5]?.promptCacheKey).toBe(promptCacheKey);
			const compactionEntry = localSessionManager.getEntries().find(entry => entry.type === "compaction");
			if (compactionEntry?.type !== "compaction") throw new Error("Expected persisted compaction entry");
			expect(compactionEntry.preserveData).toEqual({
				otherState: "keep-me",
				resultState: "keep-result",
			});
			expect(compactionEntry.preserveData).not.toHaveProperty(snapcompact.PRESERVE_KEY);
		} finally {
			await localSession.dispose();
			await localTempDir.remove();
		}
	});
	it("keeps pre-prompt context-full checks aligned with provider-anchored usage", async () => {
		await session.dispose();
		authStorage.keys.setRuntime("openai", "test-key");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];

		const mock = createMockModel({
			id: "gpt-5.5",
			provider: "openai",
			contextWindow: 10_000,
			responses: [
				{
					content: ["ok"],
					stopReason: "stop",
					usage: {
						input: 1_005,
						output: 20,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1_025,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			],
		});
		const seedUser: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		};
		const seedAssistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "thinking",
					thinking: "short reasoning",
					thinkingSignature: JSON.stringify({
						id: "rs_repro",
						type: "reasoning",
						content: [],
						encrypted_content: "blob ".repeat(30_000),
						summary: [],
					}),
				},
				{ type: "text", text: "done" },
			],
			api: mock.api,
			provider: "openai",
			model: mock.id,
			stopReason: "stop",
			usage: {
				input: 1_000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		};
		sessionManager.appendMessage(seedUser);
		sessionManager.appendMessage(seedAssistant);

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: mock,
				systemPrompt: ["Test"],
				tools: [],
				messages: [seedUser, seedAssistant],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 8_000,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "pre-prompt compacted",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		// The provider's prompt, and the answer at the output it reported for it: the
		// opaque reasoning payload is not charged at its byte size.
		const anchoredTokens = 1_000 + seedAssistant.usage.output;
		expect(session.getContextUsage({ contextWindow: 10_000 })).toMatchObject({
			tokens: anchoredTokens,
			contextWindow: 10_000,
			percent: (anchoredTokens / 10_000) * 100,
		});

		await session.prompt("small pending prompt");

		expect(compactSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(mock.calls).toHaveLength(1);
	});
	it("floors pre-prompt context-full checks by the stored conversation when provider usage is deflated", async () => {
		// Mirror of the provider-anchored test, but the large payload is real, on-wire-
		// compressible text (what a before_provider_request hook like Headroom shrinks),
		// NOT encrypted reasoning. The provider reports a deflated 1k prompt tokens, yet
		// the stored conversation is ~20k tokens — compaction MUST still fire.
		await session.dispose();
		authStorage.keys.setRuntime("openai", "test-key");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];

		const mock = createMockModel({
			id: "gpt-5.5",
			provider: "openai",
			contextWindow: 10_000,
			responses: [{ content: ["ok"], stopReason: "stop" }],
		});
		const seedUser: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		};
		// ~20k tokens of plain text in a normal text block — counted by the floor.
		const bulkText = "alpha beta gamma delta epsilon ".repeat(3_000);
		const seedAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: bulkText }],
			api: mock.api,
			provider: "openai",
			model: mock.id,
			stopReason: "stop",
			// Deflated: a before_provider_request compressor shrank the request, so the
			// provider only billed ~1k prompt tokens for a ~20k-token conversation.
			usage: {
				input: 1_000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		};
		sessionManager.appendMessage(seedUser);
		sessionManager.appendMessage(seedAssistant);

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [], messages: [seedUser, seedAssistant] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 8_000,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "pre-prompt compacted",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		// Display still shows the provider-anchored (deflated) usage, the answer
		// counted at the output the provider reported for it — only the compaction
		// decision takes the local floor.
		expect(session.getContextUsage({ contextWindow: 10_000 })?.tokens).toBe(1_000 + seedAssistant.usage.output);

		await session.prompt("small pending prompt");

		// The floor (~20k from the stored text) exceeds the 8k threshold, so the
		// deflated 1k provider count no longer suppresses compaction.
		expect(compactSpy).toHaveBeenCalled();
	});
	it("does not double-count unchanged non-message tokens in provider-anchored pre-prompt checks", async () => {
		await session.dispose();
		authStorage.keys.setRuntime("openai", "test-key");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];

		const mock = createMockModel({
			id: "gpt-5.5",
			provider: "openai",
			contextWindow: 10_000,
			responses: [
				{
					content: ["seed response"],
					stopReason: "stop",
					usage: {
						input: 8_500,
						output: 10,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 8_510,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
				{ content: ["ok"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: mock,
				systemPrompt: ["expanded system prompt ".repeat(30_000)],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 9_500,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});

		await session.prompt("seed prompt");
		expect(mock.calls).toHaveLength(1);
		cfgCompactionEnabled.set(session.settings, true);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "pre-prompt compacted",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		await session.prompt("small pending prompt");
		await drainMaintenance();

		expect(compactSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(mock.calls).toHaveLength(2);
	});
	it("does not run auto maintenance after final yield", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["handoff", "soft"]);
		cfgCompactionThresholdPercent.set(session.settings, 1);
		cfgContextPromotionEnabled.set(session.settings, false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}

		const yieldCall: ToolCall = {
			type: "toolCall",
			id: "call_yield_done",
			name: "yield",
			arguments: { data: { done: true } },
		};
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [yieldCall],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "toolUse",
			usage: {
				input: 10_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handoffSpy = vi.spyOn(session, "handoff").mockResolvedValue({ document: "handoff document" });
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({
			type: "tool_execution_end",
			toolCallId: yieldCall.id,
			toolName: "yield",
			result: {
				content: [{ type: "text", text: "Result submitted." }],
				details: { status: "success", data: { done: true } },
			},
			isError: false,
		});
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		await drainMaintenance();

		expect(handoffSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
	});

	it("persists the handoff compaction in the current session", async () => {
		const sessionFile = session.sessionFile;
		if (!sessionFile) throw new Error("Expected current session file");

		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(handoffText);

		const result = await session.handoff();
		const entries = sessionManager.getBranch();
		const compaction = entries.at(-1);

		expect(result?.document).toBe(handoffText);
		expect(session.sessionFile).toBe(sessionFile);
		expect(compaction).toMatchObject({ type: "compaction" });
		if (compaction?.type !== "compaction") throw new Error("Expected handoff compaction entry");
		expect(compaction.summary).toContain(handoffText);
		expect(session.agent.state.messages.some(message => message.role === "compactionSummary")).toBe(true);
		const persistedSessionText = await Bun.file(sessionFile).text();
		expect(persistedSessionText).toContain(JSON.stringify(handoffText));
	});

	it("does not run auto maintenance when strategy is off", async () => {
		cfgCompactionMethodOrder.set(session.settings, []);
		cfgCompactionThresholdPercent.set(session.settings, 1);
		cfgContextPromotionEnabled.set(session.settings, false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}

		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "maintenance trigger" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 10_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handoffSpy = vi.spyOn(session, "handoff");
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		await drainMaintenance();

		expect(handoffSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
	});

	it("restores default methods when enabling auto-compaction from an empty order", () => {
		cfgCompactionEnabled.set(session.settings, true);
		cfgCompactionMethodOrder.set(session.settings, []);

		expect(session.autoCompactionEnabled).toBe(false);
		session.setAutoCompactionEnabled(true);
		expect(cfgCompactionMethodOrder.get(session.settings)).toEqual([
			"remote",
			"snapcompact",
			"handoff",
			"shake",
			"soft",
		]);
		expect(session.autoCompactionEnabled).toBe(true);
	});

	/** Rebuild the session so one terminal text turn crosses a 1% threshold with a `handoff` method order. */
	async function createThresholdHandoffSession(autoContinue: boolean) {
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];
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

		const mock = createMockModel({
			responses: [
				{
					content: [{ type: "text", text: "maintenance trigger" }],
					stopReason: "stop",
					usage: {
						input: 190_000,
						output: 1_000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 191_000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			],
		});

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const agentEndWillContinue: Array<boolean | undefined> = [];
		const extensionsResult = await loadExtensions([], tempDir.path());
		const captureAgentEnd = await loadExtensionFromFactory(
			pi => {
				pi.on("agent_end", event => {
					agentEndWillContinue.push(event.willContinue);
				});
			},
			tempDir.path(),
			new EventBus(),
			extensionsResult.runtime,
			"capture-agent-end",
		);
		const extensionRunner = new ExtensionRunner(
			[captureAgentEnd],
			extensionsResult.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
		);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": autoContinue,
				"compaction.methodOrder": ["handoff", "soft"],
				"compaction.thresholdPercent": 1,
				"contextPromotion.enabled": false,
			}),
			extensionRunner,
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});

		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from here");
		return { mock, agentEndWillContinue, generateHandoffSpy };
	}

	it("completes threshold-triggered auto-handoff while the original prompt is still unwinding", async () => {
		const { mock, agentEndWillContinue, generateHandoffSpy } = await createThresholdHandoffSession(false);
		await session.prompt("Trigger threshold handoff");

		expect(mock.calls).toHaveLength(1);
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(agentEndWillContinue).toEqual([undefined]);
		const endEvents = events.filter(event => event.type === "auto_compaction_end");
		expect(endEvents).toHaveLength(1);
		expect(endEvents[0]).toMatchObject({ type: "auto_compaction_end", action: "handoff", aborted: false });
		expect(endEvents[0]).not.toMatchObject({ errorMessage: expect.any(String) });
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
	});

	it("yields the run when a threshold auto-handoff after a final answer schedules no continuation", async () => {
		// Auto-continue is enabled, but a terminal text answer never auto-continues
		// after compaction. The settle must say so: a non-yielded agent_end here
		// promises a run that never starts, so RPC hosts wait forever for the
		// prompt's `prompt_result`.
		const { mock, agentEndWillContinue, generateHandoffSpy } = await createThresholdHandoffSession(true);
		await session.prompt("Trigger threshold handoff");

		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(mock.calls).toHaveLength(1);
		expect(agentEndWillContinue).toEqual([undefined]);
		expect(events.filter(event => event.type === "agent_end")).toEqual([
			expect.objectContaining({ type: "agent_end", isTerminal: true, yielded: true }),
		]);
	});
	it("sends the handoff with the system prompt of the run before it, so it reads that run's cache", async () => {
		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());

		const extensionsResult = await loadExtensions([], tempDir.path());
		const extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
		);
		const emitBeforeAgentStart = vi.spyOn(extensionRunner, "emitBeforeAgentStart").mockResolvedValueOnce({
			systemPrompt: ["Hook override"],
		});
		vi.spyOn(extensionRunner, "emit").mockResolvedValue(undefined);

		const mock = createMockModel({
			responses: [{ content: ["normal response"] }],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
			modelRegistry,
			extensionRunner,
		});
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

		await session.prompt("hello from user");
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from here");
		await session.handoff();

		expect(emitBeforeAgentStart).toHaveBeenCalledTimes(1);
		expect(mock.calls.map(c => c.context.systemPrompt?.join("\n\n") ?? "")).toEqual(["Hook override"]);
		const handoffCall = generateHandoffSpy.mock.calls[0];
		if (!handoffCall) throw new Error("Expected generateHandoffFromContext call");
		expect(handoffCall[0].systemPrompt).toEqual(["Hook override"]);
	});

	it("forwards the agent's provider prompt-cache key to the handoff request", async () => {
		// Cache parity: the live loop routes on the agent's promptCacheKey
		// (providerPromptCacheKey), so handoff must reuse it rather than this.sessionId
		// — otherwise sessions built with a distinct key still cold-miss the cache.
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			promptCacheKey: "shared-cache-key",
			sessionId: "provider-session-id",
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
			modelRegistry,
		});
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

		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue");

		await session.handoff();

		const call = generateHandoffSpy.mock.calls[0];
		if (!call) throw new Error("Expected generateHandoffFromContext call");
		const streamOptions = call[2].streamOptions;
		expect(streamOptions.promptCacheKey).toBe("shared-cache-key");
		// Side-request lineage stays unique so append-only provider state never mixes.
		expect(streamOptions.sessionId).toContain(":side:");
		expect(streamOptions.sessionId).not.toBe("shared-cache-key");
	});

	it("saves auto-handoff document to disk when enabled", async () => {
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);

		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(handoffText);

		const result = await session.handoff(undefined, { autoTriggered: true });
		expect(result?.savedPath).toBeDefined();
		if (!result?.savedPath) throw new Error("Expected handoff document path");
		expect(result.savedPath.endsWith(".md")).toBe(true);
		const savedText = await Bun.file(result.savedPath).text();
		expect(savedText).toContain(handoffText);
	});

	it("does not save manual handoff document when save setting is enabled", async () => {
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);

		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nManual handoff");

		const result = await session.handoff();
		expect(result?.savedPath).toBeUndefined();
	});

	it("does not start handoff prompt when provided signal is already cancelled", async () => {
		const controller = new AbortController();
		controller.abort();

		const generateHandoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext");

		await expect(session.handoff(undefined, { signal: controller.signal })).rejects.toThrow("Handoff cancelled");
		expect(generateHandoffSpy).not.toHaveBeenCalled();
	});

	it("aborts handoff generation when provided signal is cancelled", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<string>();
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockImplementation((_context, _model, options) => {
				started.resolve();
				const signal = options.streamOptions.signal;
				const onAbort = () => {
					const error = new Error("aborted");
					error.name = "AbortError";
					cancelled.reject(error);
				};
				if (signal?.aborted) {
					onAbort();
				} else {
					signal?.addEventListener("abort", onAbort, { once: true });
				}
				return cancelled.promise;
			});

		const handoffPromise = session.handoff(undefined, { signal: controller.signal });
		await started.promise;
		controller.abort();

		await expect(handoffPromise).rejects.toThrow("Handoff cancelled");
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(generateHandoffSpy.mock.calls[0]?.[2]?.streamOptions?.signal?.aborted).toBe(true);
	});

	it("surfaces the reason when the harness aborts an in-flight handoff", async () => {
		const started = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<string>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation((_context, _model, options) => {
			started.resolve();
			options.streamOptions.signal?.addEventListener("abort", () => cancelled.reject(new Error("request aborted")), {
				once: true,
			});
			return cancelled.promise;
		});

		const handoffPromise = session.handoff();
		await started.promise;
		await session.abort({ reason: "Harness stopped the session" });

		await expect(handoffPromise).rejects.toThrow("Harness stopped the session");
	});

	it("surfaces the real error when generation fails without a user abort", async () => {
		// Providers throw name==="AbortError" errors on non-user conditions (stalls,
		// nested resolution failures). The handoff signal is never aborted here, so the
		// failure must surface verbatim instead of being masked as "Handoff cancelled".
		const providerError = new Error("Deepseek stream stalled");
		providerError.name = "AbortError";
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockRejectedValue(providerError);

		await expect(session.handoff()).rejects.toThrow("Deepseek stream stalled");
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(session.isGeneratingHandoff).toBe(false);
	});

	it("surfaces empty handoff generation as a failure, not a false cancel", async () => {
		// Regression for #7993: the #7904 fix stopped masking provider errors as
		// "Handoff cancelled", but an empty/whitespace-only generation still returned
		// undefined, which the /handoff caller reported as "Handoff cancelled" with no
		// detail. Empty output is a real failure and must surface as one.
		const generateHandoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("   \n  ");

		await expect(session.handoff()).rejects.toThrow("Handoff generation produced no content");
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(session.isGeneratingHandoff).toBe(false);
	});

	it("auto-triggered handoff returns undefined on empty generation for context-full fallback", async () => {
		// Auto-handoff is best-effort: an empty document must NOT throw so maintenance
		// can fall back to context-full compaction (see runAutoCompaction).
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("");

		const result = await session.handoff(undefined, { autoTriggered: true });
		expect(result).toBeUndefined();
	});
});
