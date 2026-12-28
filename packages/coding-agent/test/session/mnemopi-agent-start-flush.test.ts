/**
 * A run whose `agent_start` Mnemopi lookup folds the whole memory transcript in one synchronous step starts only once
 * the store holds every write its session queued: a write transaction left open across that fold idles past the
 * store's cap, and PostgreSQL ends it. It waits for no other session's write. Each case appends an entry one event-loop turn before its run's `agent_start` (in a
 * `before_agent_start` handler for a wake and for a prompt whose Mnemopi preparation failed, in a before-dequeue hook
 * for a continuation, in a pending before-run gate for a wake) on a claiming PostgreSQL store whose write idle cap is
 * 600 ms, while the lookup's transcript read holds the event loop for 1000 ms. A run whose lookup is not due waits
 * for nothing before it starts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import {
	loadMnemopi,
	loadMnemopiCore,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PREWALK_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ID = "01a1f700-0000-7000-8000-0000000000f1";
const OTHER_ID = "01a1f700-0000-7000-8000-0000000000f2";
/** Write idle cap 3000 - 2 * 1200 = 600 ms (`postgresWriteIdleCapMs`). */
const LEASE = { expiryMs: 3000, heartbeatMs: 1200 };
/** How long the lookup's transcript read holds the event loop: past the cap, short of the lease's expiry. */
const FOLD_MS = 1000;
const WRITE_ENTRY = "test.agent-start-flush.write";
const cleanup: Array<() => void | Promise<void>> = [];

beforeEach(async () => {
	resetSettingsForTest();
	const dir = TempDir.createSync("@omp-agent-start-flush-settings-");
	cleanup.push(() => dir.remove());
	await Settings.init({ agentDir: dir.path(), inMemory: true });
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const close of cleanup.splice(0).reverse()) await close();
	resetSettingsForTest();
	AsyncJobManager.resetForTests();
});

/** A current-version transcript of one answered turn, so the session's file exists and the lookup finds a user turn. */
function answeredTranscript(id: string): string {
	const timestamp = "2026-11-17T00:00:00.000Z";
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	return `${[
		{ type: "session", version: 3, id, timestamp, cwd: "/project" },
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "before", timestamp: 1 },
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "stored answer" }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-test",
				usage,
				stopReason: "stop",
				timestamp: 2,
			},
		},
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

interface Case {
	session: AgentSession;
	manager: SessionManager;
	state: MnemopiSessionState;
	/** Appends {@link WRITE_ENTRY} in the next `before_agent_start`, then yields one event-loop turn. */
	writeBeforeStart(): void;
	/** Appends {@link WRITE_ENTRY} in the next before-dequeue hook, then yields one event-loop turn. */
	writeBeforeDequeue(): void;
	/**
	 * Holds the next run at a before-run gate whose pending promise appends a prewalk `model_change`, then yields one
	 * event-loop turn and settles.
	 */
	writeInBeforeRunGate(): void;
	/** Makes every Mnemopi recall query fail, as an unreachable bank does. */
	failRecalls(): void;
	/** Lookup transcript reads that held the event loop for {@link FOLD_MS}. */
	folds(): number;
	/** Waits for stored writes (`flush()`, `settleOwnWrites()`) before the first `agent_start`, or so far when none came yet. */
	waitsBeforeStart(): number;
	/** Queues a write of another session on the same store that the store holds back until {@link releaseOther}. */
	holdOther(): Promise<void>;
	releaseOther(): void;
	/** Whether that write waits. */
	otherWaits(): boolean;
	continues(): number;
	settle(): Promise<void>;
}

/** A full open of a stored session on a claiming PostgreSQL store, run by an AgentSession with a Mnemopi state. */
async function openCase(url: string): Promise<Case> {
	const db: LeaseDb = await openLeaseDb("postgres", url);
	cleanup.push(() => db[Symbol.asyncDispose]());
	let held = false;
	let waiting = false;
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const storage = await db.open({
		lease: LEASE,
		// The first statement of an append names the session its fence checks: held there, no transaction is open yet.
		wrap: client => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, connection => ({
				unsafe: async (query, values) => {
					if (held && query.includes(OTHER_ID)) {
						waiting = true;
						reached.resolve();
						await release.promise;
						waiting = false;
					}
					return connection.unsafe(query, values);
				},
			})),
		}),
	});
	const file = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	await storage.writeText(file, answeredTranscript(ID));
	await storage.drain();
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	cleanup.push(() => manager.close());
	await manager.claimOpenedSession();
	expect(manager.isHistoryLoaded()).toBe(true);

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("openai", "test-key");
	cleanup.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage, path.join(db.dir.path(), "models.yml"));
	const mock = createMockModel({ provider: "openai", id: "gpt-test", handler: { content: ["answer"] } });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"todo.enabled": false,
		"retry.enabled": false,
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": db.dir.join("memory.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRetain": false,
	});
	settings.setModelRole("default", `${mock.model.provider}/${mock.model.id}`);

	let startWrite = false;
	let dequeueWrite = false;
	let gateWrite = false;
	const writeOneTurnAhead = async (): Promise<void> => {
		manager.appendCustomEntry(WRITE_ENTRY, { at: Date.now() });
		await setImmediate();
	};
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		pi => {
			pi.on("before_agent_start", async () => {
				if (!startWrite) return undefined;
				startWrite = false;
				await writeOneTurnAhead();
				return undefined;
			});
		},
		db.dir.path(),
		new EventBus(),
		runtime,
		"agent-start-flush-writer",
	);
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings,
		modelRegistry,
		toolRegistry: new Map(),
		extensionRunner: new ExtensionRunner([extension], runtime, db.dir.path(), manager, modelRegistry),
	});
	cleanup.push(() => session.dispose());
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	session.agent.addBeforeQueuedMessageDequeueHook(async () => {
		if (!dequeueWrite) return;
		dequeueWrite = false;
		await writeOneTurnAhead();
	});
	session.agent.addBeforeRunGate(() => {
		if (!gateWrite) return undefined;
		gateWrite = false;
		return (async () => {
			manager.appendModelChange(`${mock.model.provider}/${mock.model.id}`, PREWALK_MODEL_CHANGE_ROLE);
			await setImmediate();
		})();
	});

	const state = new MnemopiSessionState({
		sessionId: manager.getSessionId(),
		config: loadMnemopiConfig(settings, db.dir.path()),
		session,
	});
	setMnemopiSessionState(session, state);
	cleanup.push(() => state.dispose({ consolidate: false }));
	let recallsFail = false;
	vi.spyOn(state.memory, "recallEnhanced").mockImplementation(async () => {
		if (recallsFail) throw new Error("memory bank unreachable");
		return [];
	});
	// The lookup's transcript read on a full manager runs in the listener's synchronous step: holding it there holds
	// the event loop as a whole fold of a large transcript does.
	let looking = false;
	let folds = 0;
	const lookup = state.maybeRecallOnAgentStart.bind(state);
	vi.spyOn(state, "maybeRecallOnAgentStart").mockImplementation(() => {
		looking = true;
		try {
			return lookup();
		} finally {
			looking = false;
		}
	});
	const read = manager.readReducer.bind(manager);
	vi.spyOn(manager, "readReducer").mockImplementation(((...args: Parameters<typeof read>) => {
		if (looking && args[0] === memoryTranscriptReducer) {
			folds++;
			const until = performance.now() + FOLD_MS;
			while (performance.now() < until) {
				// Synchronous on purpose: the event loop serves no socket meanwhile.
			}
		}
		return read(...args);
	}) as typeof read);
	state.attachSessionListeners();

	let waits = 0;
	let waitsAtStart: number | undefined;
	for (const wait of ["flush", "settleOwnWrites"] as const) {
		const original = manager[wait].bind(manager);
		vi.spyOn(manager, wait).mockImplementation(() => {
			waits++;
			return original();
		});
	}
	session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "agent_start") waitsAtStart ??= waits;
	});
	let continues = 0;
	const resume = session.agent.continue.bind(session.agent);
	vi.spyOn(session.agent, "continue").mockImplementation((...args: Parameters<typeof resume>) => {
		continues++;
		return resume(...args);
	});

	return {
		session,
		manager,
		state,
		writeBeforeStart: () => {
			startWrite = true;
		},
		writeBeforeDequeue: () => {
			dequeueWrite = true;
		},
		writeInBeforeRunGate: () => {
			gateWrite = true;
		},
		failRecalls: () => {
			recallsFail = true;
		},
		folds: () => folds,
		waitsBeforeStart: () => waitsAtStart ?? waits,
		holdOther: async () => {
			const otherFile = path.join(path.dirname(file), `2026-11-17T00-00-00-000Z_${OTHER_ID}.jsonl`);
			await storage.writeText(otherFile, answeredTranscript(OTHER_ID));
			const other = await SessionManager.open(otherFile, path.dirname(otherFile), storage, {
				suppressBreadcrumb: true,
			});
			cleanup.push(() => other.close());
			await other.claimOpenedSession();
			held = true;
			cleanup.push(() => release.resolve());
			other.appendCustomEntry(WRITE_ENTRY, { at: Date.now() });
			await reached.promise;
		},
		releaseOther: () => release.resolve(),
		otherWaits: () => waiting,
		continues: () => continues,
		settle: async () => {
			do {
				await session.waitForIdle();
				await setImmediate();
			} while (session.isStreaming);
			await manager.flush().catch(() => undefined);
		},
	};
}

describe.skipIf(!POSTGRES_URL)("a run whose agent-start Mnemopi lookup folds the whole transcript", () => {
	it("starts a wake only once the write its before_agent_start handler queued is stored", async () => {
		const run = await openCase(POSTGRES_URL ?? "");
		run.writeBeforeStart();

		expect(
			await run.session.sendCustomMessage(
				{ customType: "test-card", content: "card", display: false, attribution: "agent" },
				{ triggerTurn: true },
			),
		).toBe(true);
		await run.settle();

		expect(run.folds()).toBe(1);
		expect(run.manager.getPersistenceFailure()?.message).toBeUndefined();
	}, 60_000);

	it("starts a prompt whose Mnemopi preparation failed only once the write its before_agent_start handler queued is stored", async () => {
		const run = await openCase(POSTGRES_URL ?? "");
		run.failRecalls();
		run.writeBeforeStart();

		await run.session.prompt("question");
		await run.settle();

		expect(run.state.hasRecalledForFirstTurn).toBe(false);
		expect(run.folds()).toBe(1);
		expect(run.manager.getPersistenceFailure()?.message).toBeUndefined();
	}, 60_000);

	it("starts a continuation only once the write its before-dequeue hook queued is stored", async () => {
		const run = await openCase(POSTGRES_URL ?? "");
		run.writeBeforeDequeue();

		// Only a user's queued message gets a memory preparation: an agent's leaves the lookup due.
		await run.session.followUp("follow-up directive", undefined, { synthetic: true });
		await run.settle();

		expect(run.continues()).toBeGreaterThan(0);
		expect(run.folds()).toBe(1);
		expect(run.manager.getPersistenceFailure()?.message).toBeUndefined();
	}, 60_000);

	// Stands for the prewalk rollback gate (agent-session.ts registers it with `addBeforeRunGate`), whose restore appends
	// this same prewalk `model_change`: same mechanism and entry, held here for one event-loop turn because the real
	// rollback's later awaits leave its timing uncontrolled.
	it("commits the write a pending before-run gate queued before the lookup's fold", async () => {
		const run = await openCase(POSTGRES_URL ?? "");
		run.writeInBeforeRunGate();

		expect(
			await run.session.sendCustomMessage(
				{ customType: "test-card", content: "card", display: false, attribution: "agent" },
				{ triggerTurn: true },
			),
		).toBe(true);
		await run.settle();

		expect(
			run.manager
				.getEntries()
				.some(entry => entry.type === "model_change" && entry.role === PREWALK_MODEL_CHANGE_ROLE),
		).toBe(true);
		expect(run.folds()).toBe(1);
		expect(run.manager.getPersistenceFailure()?.message).toBeUndefined();
	}, 60_000);

	it("starts a wake while another session's write is under way", async () => {
		const run = await openCase(POSTGRES_URL ?? "");
		await run.holdOther();

		expect(
			await withTimeout(
				run.session.sendCustomMessage(
					{ customType: "test-card", content: "card", display: false, attribution: "agent" },
					{ triggerTurn: true },
				),
				10_000,
				"The wake waited for the other session's write",
			),
		).toBe(true);
		await withTimeout(run.session.waitForIdle(), 10_000, "The wake's run waited for the other session's write");

		expect(run.folds()).toBe(1);
		expect(run.otherWaits()).toBe(true);
		run.releaseOther();
		await run.settle();
		expect(run.manager.getPersistenceFailure()?.message).toBeUndefined();
	}, 60_000);

	it("waits for nothing before a run whose lookup is not due", async () => {
		const run = await openCase(POSTGRES_URL ?? "");
		run.state.hasRecalledForFirstTurn = true;
		run.writeBeforeStart();

		expect(
			await run.session.sendCustomMessage(
				{ customType: "test-card", content: "card", display: false, attribution: "agent" },
				{ triggerTurn: true },
			),
		).toBe(true);
		await run.settle();

		expect(run.folds()).toBe(0);
		expect(run.waitsBeforeStart()).toBe(0);
	}, 60_000);
});
