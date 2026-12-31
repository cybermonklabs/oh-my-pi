import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";

/**
 * How long a row watches for a turn the session must not start. A real timer: the turn of a background delivery
 * starts after the session's idle delivery window, a real timer too.
 */
const WATCH_MS = 3_000;

interface Home {
	session: AgentSession;
	mock: MockModel;
	/** Settles when the session's first turn sends its model request. */
	turnStarted: Promise<void>;
	/** The session's transcript file, which a revived session reads. */
	sessionFile: string;
}

/** Distinct words, so the tokenizer cannot collapse them. */
function words(count: number): string {
	return Array.from({ length: count }, (_, i) => `w${i * 7919}`).join(" ");
}

/** Whether a turn started within {@link WATCH_MS}. */
async function startsWithinWatch(turnStarted: Promise<void>): Promise<boolean> {
	const watch = Promise.withResolvers<false>();
	const timer = setTimeout(watch.resolve, WATCH_MS, false);
	try {
		return await Promise.race([turnStarted.then(() => true as const), watch.promise]);
	} finally {
		clearTimeout(timer);
	}
}

interface StoredEntry {
	type?: string;
	customType?: string;
	message?: { role?: string; stopReason?: string };
}

/**
 * What the transcript file holds once the session is disposed: replies a dispose cut off, and the custom messages of
 * each type. The dispose releases the session's copy in memory, so a revived session has only the file.
 */
async function stored(sessionFile: string): Promise<{ aborted: number; custom: string[] }> {
	const entries = (await Bun.file(sessionFile).text())
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as StoredEntry);
	return {
		aborted: entries.filter(
			entry =>
				entry.type === "message" && entry.message?.role === "assistant" && entry.message.stopReason === "aborted",
		).length,
		custom: entries.filter(entry => entry.type === "custom_message").map(entry => entry.customType ?? ""),
	};
}

describe("a park of a session homed on another thread", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	const homes: AgentSession[] = [];
	/** Opens every round trip a row left closed, so no park outlives its row. */
	const roundTrips: Array<() => void> = [];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-park-worker-hold-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(async () => {
		for (const open of roundTrips.splice(0)) open();
		for (const session of homes.splice(0)) await session.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		authStorage.close();
		tempDir.removeSync();
	});

	/**
	 * An idle session with a transcript file, whose every model request waits a minute before its reply, unless a
	 * dispose aborts it.
	 */
	async function createHome(
		owner: { agentId?: string; asyncJobManager?: AsyncJobManager } = {},
		/** The transcript of a parked agent, which the new session reopens as a revive does. */
		revives?: string,
		/**
		 * An extension on the session's home, for a compaction: the transcript then holds three long turns, which a
		 * manual compaction that keeps the last few tokens cuts.
		 */
		extension?: ExtensionFactory,
	): Promise<Home> {
		const turnStarted = Promise.withResolvers<void>();
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			handler: () => {
				turnStarted.resolve();
				return { content: ["late reply"], delayMs: 60_000 };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": extension !== undefined,
			"compaction.keepRecentTokens": 50,
			"compaction.thresholdTokens": 300_000,
			"compaction.idleEnabled": false,
			"compaction.autoContinue": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		settings.setModelRole("default", `${mock.model.provider}/${mock.model.id}`);
		const sessionManager = revives
			? await SessionManager.open(revives, tempDir.path())
			: SessionManager.create(tempDir.path(), tempDir.path());
		if (!revives) {
			// The subagent's finished run: a transcript gets its file only once it holds a reply.
			for (let turn = 1; turn <= (extension ? 3 : 1); turn++) {
				const text = extension ? `turn ${turn} ${words(400)}` : "earlier work";
				sessionManager.appendMessage({ role: "user", content: text, timestamp: turn * 10 });
				const reply = makeAssistantMessage();
				sessionManager.appendMessage(extension ? { ...reply, content: [{ type: "text", text }] } : reply);
			}
			await sessionManager.flush();
		}
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("the session has no transcript file");
		const modelRegistry = new ModelRegistry(authStorage);
		let extensionRunner: ExtensionRunner | undefined;
		if (extension) {
			const runtime = new ExtensionRuntime();
			const loaded = await loadExtensionFromFactory(extension, tempDir.path(), new EventBus(), runtime, "test-hook");
			extensionRunner = new ExtensionRunner([loaded], runtime, tempDir.path(), sessionManager, modelRegistry);
		}
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map(),
			...(extensionRunner ? { extensionRunner } : {}),
			...owner,
		});
		homes.push(session);
		session.yieldQueue.register<string>("test-result", {
			build: entries => ({
				role: "custom",
				customType: "test-result",
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		return { session, mock, turnStarted: turnStarted.promise, sessionFile };
	}

	/**
	 * `session` as main sees a session homed on worker `w1`: its key names that thread, and each call to its home takes
	 * a round trip. The dispose's round trip stays open until `disposeArrives` settles; `answerArrives` holds the park
	 * answer's way back the same way, and `onHeld` runs once the home has answered (and taken its hold).
	 */
	function homedOnWorker(
		session: AgentSession,
		hooks: {
			onDispose?: () => void;
			disposeArrives?: Promise<void>;
			answerArrives?: Promise<void>;
			onHeld?: () => void;
			/** Runs each time main asks the home whether the session is quiet; the home does not answer when it returns false. */
			onAsk?: () => boolean;
		},
	): AgentSessionHandle {
		return new Proxy(session, {
			get(target, property) {
				if (property === "instanceKey") return `w1:${target.instanceKey}`;
				if (property === "dispose") {
					return async (...args: Parameters<AgentSession["dispose"]>) => {
						hooks.onDispose?.();
						await hooks.disposeArrives;
						return target.dispose(...args);
					};
				}
				if (property === "holdForPark") {
					return async () => {
						if (hooks.onAsk?.() === false) return new Promise<never>(() => {});
						const hold = await target.holdForPark();
						hooks.onHeld?.();
						await hooks.answerArrives;
						return hold;
					};
				}
				// Releases before this one asked the home under this name.
				if (property === "ircWakesPendingNow") {
					return async () => {
						const pending = target.ircWakesPending;
						hooks.onHeld?.();
						await hooks.answerArrives;
						return pending;
					};
				}
				const value: unknown = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as unknown as AgentSessionHandle;
	}

	/** Parks `id` and settles once the park sent its dispose, which `disposeArrives` then holds on its way. */
	function parkUntilDisposeSent(id: string, session: AgentSession) {
		const disposeSent = Promise.withResolvers<void>();
		const disposeArrives = Promise.withResolvers<void>();
		roundTrips.push(disposeArrives.resolve);
		const handle = homedOnWorker(session, { onDispose: disposeSent.resolve, disposeArrives: disposeArrives.promise });
		AgentRegistry.global().register({ id, displayName: "task", kind: "sub", session: handle, status: "idle" });
		AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 });
		const parking = AgentLifecycleManager.global().park(id);
		return { parking, disposeSent: disposeSent.promise, deliverDispose: disposeArrives.resolve };
	}

	it("starts no turn for a background result that arrives after its quiet answer, and keeps the result in the transcript", async () => {
		const { session, mock, turnStarted, sessionFile } = await createHome();
		const { parking, disposeSent, deliverDispose } = parkUntilDisposeSent("P", session);
		await disposeSent;

		const receipt = session.yieldQueue.enqueueWithReceipt("test-result", "JOB RESULT").then(
			() => "taken",
			(error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
		);
		const started = await startsWithinWatch(turnStarted);
		deliverDispose();
		await parking;

		expect(AgentRegistry.global().get("P")?.status).toBe("parked");
		// The dispose writes the held result into the transcript without a turn, and its receipt settles as delivered.
		expect({ started, requests: mock.calls.length, receipt: await receipt, ...(await stored(sessionFile)) }).toEqual({
			started: false,
			requests: 0,
			receipt: "taken",
			aborted: 0,
			custom: ["test-result"],
		});
	});

	it("starts no turn for a message it sends itself after its quiet answer, and keeps the message", async () => {
		const { session, mock, turnStarted, sessionFile } = await createHome();
		const { parking, disposeSent, deliverDispose } = parkUntilDisposeSent("P", session);
		await disposeSent;

		const sending = session
			.sendCustomMessage(
				{ customType: "test-note", content: "ADVISOR NOTE", display: false, attribution: "agent" },
				{ triggerTurn: true },
			)
			.catch(() => {});
		const started = await startsWithinWatch(turnStarted);
		deliverDispose();
		await parking;
		await sending;

		// The message reaches the transcript without a turn; the revived session sees it.
		expect({ started, requests: mock.calls.length, ...(await stored(sessionFile)) }).toEqual({
			started: false,
			requests: 0,
			aborted: 0,
			custom: ["test-note"],
		});
	});

	it("starts no turn for a prompt its own code sends after its quiet answer, and drops the prompt", async () => {
		const { session, mock, turnStarted, sessionFile } = await createHome();
		const { parking, disposeSent, deliverDispose } = parkUntilDisposeSent("P", session);
		await disposeSent;

		// An extension on the session's home prompts it (`pi.sendUserMessage`).
		const sending = session.sendUserMessage("EXTENSION PROMPT").then(
			() => "sent",
			(error: unknown) => (error instanceof PromptDroppedError ? "dropped" : `failed: ${String(error)}`),
		);
		const started = await startsWithinWatch(turnStarted);
		deliverDispose();
		await parking;

		// Dropped as a prompt made during a dispose is: its sender hears it, and nothing waits on the dispose.
		expect({ started, requests: mock.calls.length, sending: await sending, ...(await stored(sessionFile)) }).toEqual({
			started: false,
			requests: 0,
			sending: "dropped",
			aborted: 0,
			custom: [],
		});
	});

	it("does not take a follow-up its own code sends after its quiet answer, which the dispose would lose", async () => {
		const { session, mock, turnStarted, sessionFile } = await createHome();
		const { parking, disposeSent, deliverDispose } = parkUntilDisposeSent("P", session);
		await disposeSent;

		// An extension on the session's home queues a follow-up (`pi.sendUserMessage(text, { deliverAs: "followUp" })`).
		const sending = session.sendUserMessage("EXTENSION FOLLOW-UP", { deliverAs: "followUp" }).then(
			() => "sent",
			(error: unknown) => (error instanceof PromptDroppedError ? "dropped" : `failed: ${String(error)}`),
		);
		const started = await startsWithinWatch(turnStarted);
		deliverDispose();
		await parking;

		// A queued follow-up would wait for a drain the dispose skips, and the dispose clears the queue: the sender
		// hears the drop instead of an acknowledgement for input that is gone.
		expect({ started, requests: mock.calls.length, sending: await sending, ...(await stored(sessionFile)) }).toEqual({
			started: false,
			requests: 0,
			sending: "dropped",
			aborted: 0,
			custom: [],
		});
	});

	it("keeps a background result its park held in the transcript the revived session loads, with no turn, and settles it delivered", async () => {
		const jobs = new AsyncJobManager({ retentionMs: 60_000 });
		const home = await createHome({ agentId: "P", asyncJobManager: jobs });
		// Settles once the result is queued, with what becomes of its receipt (wrapped: a promise would adopt it).
		const resultQueued = Promise.withResolvers<{ outcome: Promise<string> }>();
		const enqueue = home.session.yieldQueue.enqueueWithReceipt.bind(home.session.yieldQueue);
		vi.spyOn(home.session.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
			const receipt = enqueue(kind, entry);
			if (kind === "async-result") {
				resultQueued.resolve({
					outcome: receipt.then(
						() => "taken",
						(error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
					),
				});
			}
			return receipt;
		});
		const { parking, disposeSent, deliverDispose } = parkUntilDisposeSent("P", home.session);
		await disposeSent;

		// A job of the agent ends after the quiet answer: the session holds its result until the dispose.
		jobs.register("bash", "held job", async () => "HELD RESULT", { id: "held-job", ownerId: "P" });
		const held = await resultQueued.promise;
		deliverDispose();
		await parking;

		// The agent revives from its transcript.
		const revived = await createHome({ agentId: "P", asyncJobManager: jobs }, home.sessionFile);
		const loaded = revived.session.sessionManager.buildSessionContext().messages;
		const evicted = jobs.getEvictedJob("held-job");
		expect({
			receipt: await held.outcome,
			loaded: loaded.some(
				message => message.role === "custom" && JSON.stringify(message.content).includes("HELD RESULT"),
			),
			stored: await stored(home.sessionFile),
			revivedTurn: await startsWithinWatch(revived.turnStarted),
			requests: home.mock.calls.length + revived.mock.calls.length,
			// The dispose clears the agent's finished jobs; the record says the result reached it.
			evicted: { delivered: evicted?.delivered, reason: evicted?.reason },
		}).toEqual({
			receipt: "taken",
			loaded: true,
			stored: { aborted: 0, custom: ["async-result"] },
			revivedTurn: false,
			requests: 0,
			evicted: { delivered: true, reason: "cleared" },
		});
	});

	it("keeps in its job row a background result that ends after the park, as before", async () => {
		const jobs = new AsyncJobManager({ retentionMs: 60_000 });
		const home = await createHome({ agentId: "P", asyncJobManager: jobs });
		const { parking, disposeSent, deliverDispose } = parkUntilDisposeSent("P", home.session);
		await disposeSent;
		deliverDispose();
		await parking;

		// A job of the agent ends after the park, when the agent has no session: no one takes its result.
		jobs.register("bash", "late job", async () => "LATE RESULT", { id: "late-job", ownerId: "P" });
		await jobs.waitForOwnerJobs("P");
		expect(await jobs.drainDeliveries({ timeoutMs: 5_000, filter: { ownerId: "P" } })).toBe(true);

		// The agent revives: its transcript does not hold the result, and no turn starts for it.
		const revived = await createHome({ agentId: "P", asyncJobManager: jobs }, home.sessionFile);
		expect({
			row: jobs.getJob("late-job")?.resultText,
			consumed: jobs.isJobResultConsumed("late-job"),
			stored: await stored(home.sessionFile),
			revivedTurn: await startsWithinWatch(revived.turnStarted),
			requests: home.mock.calls.length + revived.mock.calls.length,
		}).toEqual({
			row: "LATE RESULT",
			consumed: false,
			stored: { aborted: 0, custom: [] },
			revivedTurn: false,
			requests: 0,
		});
	});

	it("gives the home back the turns it held when the park keeps the session", async () => {
		const { session, mock, turnStarted } = await createHome();
		const held = Promise.withResolvers<void>();
		const answerArrives = Promise.withResolvers<void>();
		roundTrips.push(answerArrives.resolve);
		const handle = homedOnWorker(session, { answerArrives: answerArrives.promise, onHeld: held.resolve });
		AgentRegistry.global().register({ id: "P", displayName: "task", kind: "sub", session: handle, status: "idle" });
		AgentLifecycleManager.global().adopt("P", { idleTtlMs: 0 });
		const parking = AgentLifecycleManager.global().park("P");

		// The home answered quiet and holds its turns; while the answer is on its way, a result arrives and a message
		// to the agent cancels the park (ensureLive waits for the cancelled park to end).
		// A park that does not ask the home (older releases) disposes the session at once instead.
		await Promise.race([held.promise, parking]);
		const receipt = session.yieldQueue.enqueueWithReceipt("test-result", "JOB RESULT").then(
			() => "taken",
			() => "refused",
		);
		const live = AgentLifecycleManager.global().ensureLive("P");
		answerArrives.resolve();
		await parking;
		expect(await live).toBe(handle);

		expect(AgentRegistry.global().get("P")?.session).toBe(handle);
		expect(await startsWithinWatch(turnStarted)).toBe(true);
		expect(await receipt).toBe("taken");
		expect(mock.calls).toHaveLength(1);
	});

	it("keeps a session whose background result came before its park, and runs the result's turn", async () => {
		const { session, mock, turnStarted } = await createHome();
		// The result comes first: its idle delivery waits out the delivery window (and, with compaction on, a
		// compaction under way), and then starts its turn by itself.
		const receipt = session.yieldQueue.enqueueWithReceipt("test-result", "JOB RESULT").then(
			() => "taken",
			() => "refused",
		);
		const disposeSent = Promise.withResolvers<void>();
		const disposeArrives = Promise.withResolvers<void>();
		roundTrips.push(disposeArrives.resolve);
		const handle = homedOnWorker(session, { onDispose: disposeSent.resolve, disposeArrives: disposeArrives.promise });
		AgentRegistry.global().register({ id: "P", displayName: "task", kind: "sub", session: handle, status: "idle" });
		// A long idle limit: this park is the only one, also once it keeps the session.
		AgentLifecycleManager.global().adopt("P", { idleTtlMs: 60_000 });
		const parking = AgentLifecycleManager.global().park("P");

		const started = await Promise.race([turnStarted.then(() => true), disposeSent.promise.then(() => false)]);
		disposeArrives.resolve();
		await parking;

		expect({
			started,
			kept: AgentRegistry.global().get("P")?.session === handle,
			receipt: await receipt,
			requests: mock.calls.length,
		}).toEqual({ started: true, kept: true, receipt: "taken", requests: 1 });
	});

	it("keeps a session on main's thread whose background result came before its park, and runs the result's turn", async () => {
		const { session, mock, turnStarted } = await createHome();
		// The result's idle delivery waits out the delivery window, and then starts its turn by itself.
		const receipt = session.yieldQueue.enqueueWithReceipt("test-result", "JOB RESULT").then(
			() => "taken",
			() => "refused",
		);
		AgentRegistry.global().register({ id: "P", displayName: "task", kind: "sub", session, status: "idle" });
		AgentLifecycleManager.global().adopt("P", { idleTtlMs: 60_000 });
		await AgentLifecycleManager.global().park("P");
		const kept = AgentRegistry.global().get("P")?.session === session;

		expect({
			kept,
			started: await startsWithinWatch(turnStarted),
			receipt: await receipt,
			requests: mock.calls.length,
		}).toEqual({ kept: true, started: true, receipt: "taken", requests: 1 });
	});

	it("keeps a background result its park held in the transcript when a compaction has the session's listener at the dispose", async () => {
		const hookEntered = Promise.withResolvers<void>();
		const hookGate = Promise.withResolvers<void>();
		roundTrips.push(hookGate.resolve);
		const { session, mock, turnStarted, sessionFile } = await createHome({}, undefined, pi => {
			pi.on("session_before_compact", async () => {
				hookEntered.resolve();
				await hookGate.promise;
				return { cancel: true };
			});
		});
		// A manual compaction takes the agent's listener at its start and waits in its hook.
		const compacting = session.compact().then(
			() => "compacted",
			(error: unknown) => (error instanceof Error ? error.constructor.name : String(error)),
		);
		await hookEntered.promise;
		const { parking, disposeSent, deliverDispose } = parkUntilDisposeSent("P", session);
		await disposeSent;

		const receipt = session.yieldQueue.enqueueWithReceipt("test-result", "JOB RESULT").then(
			() => "taken",
			(error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
		);
		const started = await startsWithinWatch(turnStarted);
		deliverDispose();
		hookGate.resolve();
		await parking;

		// The dispose writes the held result while the compaction still has the listener: straight into the file.
		expect({
			status: AgentRegistry.global().get("P")?.status,
			started,
			requests: mock.calls.length,
			receipt: await receipt,
			compaction: await compacting,
			...(await stored(sessionFile)),
		}).toEqual({
			status: "parked",
			started: false,
			requests: 0,
			receipt: "taken",
			compaction: "CompactionCancelledError",
			aborted: 0,
			custom: ["test-result"],
		});
	});

	it("asks the home of each idle agent over the cap once its scheduled work settles, not while it waits", async () => {
		const asks: string[] = [];
		const ids = ["Old", "New"] as const;
		const agents: Record<string, { session: AgentSession; handle: AgentSessionHandle; stale: boolean }> = {};
		for (const id of ids) {
			const { session } = await createHome();
			// A home asked many times stops answering: a cap that keeps asking ends its loop and fails the row.
			const onAsk = () => asks.push(id) < 20;
			const home = { session, handle: homedOnWorker(session, { onAsk }), stale: false };
			// A result whose delivery ends without a turn once it is stale.
			session.yieldQueue.register<string>("stale-result", {
				isStale: () => home.stale,
				build: entries => ({
					role: "custom",
					customType: "stale-result",
					content: entries.join("\n"),
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			});
			agents[id] = home;
		}
		/** Settles once `id`'s home has no turn in flight any more, as the home tells its observers. */
		const settles = (id: string): Promise<void> => {
			const { session } = agents[id]!;
			const settled = Promise.withResolvers<void>();
			const stop = session.subscribeWakeState(() => {
				if (!session.turnInFlight) settled.resolve();
			});
			return settled.promise.finally(stop);
		};
		// Each home schedules the delivery of a result: it waits out the idle delivery window, the second one later.
		const oldSettles = settles("Old");
		agents.Old!.session.yieldQueue.enqueueWithReceipt("stale-result", "OLD RESULT").catch(() => {});
		await Bun.sleep(400);
		const newSettles = settles("New");
		agents.New!.session.yieldQueue.enqueueWithReceipt("stale-result", "NEW RESULT").catch(() => {});
		for (const id of ids) {
			agents[id]!.stale = true;
			AgentRegistry.global().register({
				id,
				displayName: "task",
				kind: "sub",
				session: agents[id]!.handle,
				status: "idle",
			});
			// Two idle agents over a cap of one; a long idle limit, so only the cap parks.
			AgentLifecycleManager.global().adopt(id, { idleTtlMs: 60_000, maxIdleAgents: 1 });
		}
		await Bun.sleep(100);
		const whileBothWait = [...asks];
		await oldSettles;
		await Bun.sleep(100);
		const afterOldSettled = [...asks];
		await newSettles;
		// The cap parks the agent idle longest, once.
		for (let waited = 0; waited < 3_000 && AgentRegistry.global().get("Old")?.status !== "parked"; waited += 20) {
			await Bun.sleep(20);
		}
		await Bun.sleep(100);

		expect({
			whileBothWait,
			afterOldSettled,
			asks,
			old: AgentRegistry.global().get("Old")?.status,
			new: AgentRegistry.global().get("New")?.status,
		}).toEqual({ whileBothWait: [], afterOldSettled: [], asks: ["Old"], old: "parked", new: "idle" });
	});
});
