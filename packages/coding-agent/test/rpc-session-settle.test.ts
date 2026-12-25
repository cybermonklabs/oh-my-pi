import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { fakeSettleSession } from "./helpers/settle-session";

const agentStart: AgentSessionEvent = { type: "agent_start" };
const terminalEnd: AgentSessionEvent = { type: "agent_end", messages: [], isTerminal: true };

/** Session whose live-run and background-work state the test drives, with AgentSession's settle waits. */
function createSession() {
	const backgroundDone = Promise.withResolvers<void>();
	const session = Object.assign(fakeSettleSession(), { pendingAsyncWork: false, settleCalls: 0 });
	session.hasPendingAsyncWork = () => session.pendingAsyncWork;
	session.settleAsyncWork = async () => {
		session.settleCalls++;
		await backgroundDone.promise;
	};
	return { session, finishBackgroundWork: backgroundDone.resolve };
}

function nextMacrotask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

async function settleLoop(): Promise<void> {
	for (let hop = 0; hop < 4; hop++) await nextMacrotask();
}

function harness(session = fakeSettleSession()) {
	const frames: object[] = [];
	const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
	return { session, frames, watcher };
}

describe("RpcSessionSettleWatcher", () => {
	test("a yield with background work pending settles only after that work wakes and ends the session", async () => {
		const { session, finishBackgroundWork } = createSession();
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));

		// A transition check without agent activity owes no frame.
		await watcher.check();
		expect(frames).toEqual([]);

		session.pendingAsyncWork = true;
		watcher.observe(agentStart);
		watcher.observe(terminalEnd);
		await settleLoop();
		expect(frames).toEqual([]);
		expect(session.settleCalls).toBe(1);

		// The background job delivers: a follow-up run starts, yields, and nothing remains.
		session.pendingAsyncWork = false;
		watcher.observe(agentStart);
		watcher.observe(terminalEnd);
		finishBackgroundWork();
		await settleLoop();
		await settleLoop();

		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	// A busy report owed only to background work, with no run and no check under way: nothing else
	// re-checks once that work ends, so the report would never be closed.
	test("isSettled() reporting false for pending background work settles once that work ends, with no agent_start", async () => {
		const { session, finishBackgroundWork } = createSession();
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		session.pendingAsyncWork = true;

		expect(watcher.isSettled()).toBe(false);
		expect(session.settleCalls).toBe(1);
		await settleLoop();
		expect(frames).toEqual([]);

		session.pendingAsyncWork = false;
		finishBackgroundWork();
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("does not settle while another run is live, then settles on that run's terminal end", async () => {
		const { session } = createSession();
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));

		watcher.observe(agentStart);
		session.isStreaming = true;
		watcher.observe(terminalEnd);
		await settleLoop();
		expect(frames).toEqual([]);

		session.isStreaming = false;
		watcher.observe(terminalEnd);
		await settleLoop();
		watcher.observe(terminalEnd);
		await settleLoop();

		// One stretch of activity settles once, even with a repeated terminal end.
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("isSettled() reporting false for an admitted submission marks active so check() settles once cleared", async () => {
		const { session } = createSession();
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		session.hasAdmittedSubmission = true;

		expect(watcher.isSettled()).toBe(false);
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([]);

		session.hasAdmittedSubmission = false;
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("isSettled() arms one coalesced re-check on waitForAdmittedSubmissions and settles when it resolves", async () => {
		const session = fakeSettleSession();
		let waitCalls = 0;
		const waitForAdmittedSubmissions = session.waitForAdmittedSubmissions;
		session.waitForAdmittedSubmissions = () => {
			waitCalls++;
			return waitForAdmittedSubmissions();
		};
		session.hasAdmittedSubmission = true;
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));

		expect(watcher.isSettled()).toBe(false);
		expect(watcher.isSettled()).toBe(false);
		expect(watcher.isSettled()).toBe(false);
		expect(waitCalls).toBe(1);
		await settleLoop();
		expect(frames).toEqual([]);

		session.hasAdmittedSubmission = false;
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("agent_end while another submission is admitted settles once that admitted submission exits without agent_start", async () => {
		const session = fakeSettleSession();
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));

		watcher.observe(agentStart);
		session.hasAdmittedSubmission = true;
		watcher.observe(terminalEnd);
		await settleLoop();
		expect(frames).toEqual([]);

		session.hasAdmittedSubmission = false;
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("disposing a session during a pending stream wait runs one check and arms no second re-check", async () => {
		const session = fakeSettleSession();
		let waitCalls = 0;
		const waitForStreamEnd = session.waitForStreamEnd;
		session.waitForStreamEnd = () => {
			waitCalls++;
			return waitForStreamEnd();
		};
		session.isStreaming = true;
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		let checkCalls = 0;
		const check = watcher.check.bind(watcher);
		watcher.check = () => {
			checkCalls++;
			return check();
		};

		expect(watcher.isSettled()).toBe(false);
		expect(waitCalls).toBe(1);
		await settleLoop();
		expect(checkCalls).toBe(0);

		// Dispose while isStreaming still holds: the pending wait resolves, one check runs, and no new wait is armed.
		session.isDisposed = true;
		await settleLoop();
		expect(checkCalls).toBe(1);
		expect(waitCalls).toBe(1);
		expect(frames).toEqual([]);
	});

	test("a wait that ends inside a session transition settles nothing until it ends, then re-arms for the restored state", async () => {
		const session = fakeSettleSession();
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		session.queuedMessageCount = 1;
		expect(watcher.isSettled()).toBe(false);

		// A switch moves the queue aside: the queue wait ends on that transient state.
		session.isSessionTransitioning = true;
		session.queuedMessageCount = 0;
		await settleLoop();
		expect(frames).toEqual([]);

		// The switch rolls back and restores the queue; no host check follows.
		session.queuedMessageCount = 1;
		session.isSessionTransitioning = false;
		await settleLoop();
		expect(frames).toEqual([]);

		// The host empties the restored queue: the stretch settles once.
		session.queuedMessageCount = 0;
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("holds write no session_settled until the last one is released, which settles once", async () => {
		const session = fakeSettleSession();
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		const releaseFirst = watcher.hold();
		const releaseSecond = watcher.hold();

		// A run ends and a host check runs while both holds are open.
		watcher.observe(agentStart);
		watcher.observe(terminalEnd);
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([]);

		releaseFirst();
		await settleLoop();
		expect(frames).toEqual([]);

		// A release acts once: calling it again must not close the other hold.
		releaseFirst();
		await settleLoop();
		expect(frames).toEqual([]);

		releaseSecond();
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("a hold opened and released while a check waits between its hops writes a frame queued meanwhile first", async () => {
		const session = fakeSettleSession();
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		watcher.observe(agentStart);
		const checking = watcher.check();
		// The check's first hop runs, and the check queues its second hop in the microtasks after it.
		await nextMacrotask();
		for (let turn = 0; turn < 4; turn++) await Promise.resolve();

		const release = watcher.hold();
		// Stands for a prompt_result the held change reports: written one macrotask later.
		setImmediate(() => frames.push({ type: "prompt_result" }));
		release();
		await checking;
		await settleLoop();
		expect(frames).toEqual([{ type: "prompt_result" }, { type: "session_settled" }]);
	});

	test("isSettled() reads a running session transition as busy, and the transition's end settles that stretch once", async () => {
		const { session, frames, watcher } = harness();
		session.isSessionTransitioning = true;
		expect(watcher.isSettled()).toBe(false);
		// A check while the transition runs writes nothing.
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([]);

		// The change starts no run and no host check follows: its end alone closes the busy answer.
		session.isSessionTransitioning = false;
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("isSettled() reads an open hold as busy, and the release of the last hold settles that stretch once", async () => {
		const { frames, watcher } = harness();
		const releaseFirst = watcher.hold();
		const releaseSecond = watcher.hold();
		expect(watcher.isSettled()).toBe(false);

		releaseFirst();
		await settleLoop();
		expect(frames).toEqual([]);

		releaseSecond();
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("a transition that ends while a run is still live writes no frame, and the run's terminal agent_end settles the stretch once", async () => {
		const { session, frames, watcher } = harness();
		session.isSessionTransitioning = true;
		expect(watcher.isSettled()).toBe(false);

		// A run is live when the transition ends.
		session.isStreaming = true;
		session.isSessionTransitioning = false;
		await settleLoop();
		expect(frames).toEqual([]);

		session.isStreaming = false;
		watcher.observe(terminalEnd);
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});
});

describe("AgentSession settle waits on dispose", () => {
	let directory: string;
	let authStorage: AuthStorage;
	let created: AgentSession | undefined;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-settle-dispose-"));
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		await created?.dispose();
		created = undefined;
		authStorage.close();
		await removeWithRetries(directory);
	});

	test("waitForStreamEnd resolves when a session is disposed while a prompt is held in before_agent_start", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory(directory);
		const modelRegistry = new ModelRegistry(authStorage, path.join(directory, "models.yml"));
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("before_agent_start", async () => {
					entered.resolve();
					await release.promise;
					return undefined;
				});
			},
			directory,
			new EventBus(),
			runtime,
			"hold-agent-start",
		);
		const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
					systemPrompt: ["Test"],
					tools: [],
				},
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			extensionRunner: new ExtensionRunner([extension], runtime, directory, sessionManager, modelRegistry),
		});
		created = session;

		const prompt = session.prompt("hold in before_agent_start");
		try {
			await withTimeout(entered.promise, 5_000, "before_agent_start never ran");
			expect(session.isStreaming).toBe(true);

			const streamEnded = session.waitForStreamEnd();
			await session.dispose();
			await withTimeout(streamEnded, 1_000, "waitForStreamEnd did not resolve on dispose");
		} finally {
			release.resolve();
			await prompt.catch(() => {});
		}
	});

	// If this regresses, RPC's settle watcher writes `session_settled` for a session disposed while its check waited out
	// background work: the check resumes once that work ends and finds the disposed session quiet.
	test("RPC's settle check that resumes after its session was disposed writes no session_settled", async () => {
		const manager = new AsyncJobManager({});
		const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
					systemPrompt: ["Test"],
					tools: [],
				},
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(directory),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, path.join(directory, "models.yml")),
			agentId: "Main",
			asyncJobManager: manager,
		});
		created = session;
		// The job outlives the dispose: it ends only once the test lets it.
		const finish = Promise.withResolvers<void>();
		manager.register(
			"bash",
			"a background job",
			async () => {
				await finish.promise;
				return "the background job finished";
			},
			{ ownerId: "Main" },
		);
		const frames: object[] = [];
		const watcher = new RpcSessionSettleWatcher(
			session,
			frame => frames.push(frame),
			() => false,
		);
		const settling = Promise.withResolvers<void>();
		const settleAsyncWork = session.settleAsyncWork.bind(session);
		spyOn(session, "settleAsyncWork").mockImplementation(options => {
			settling.resolve();
			return settleAsyncWork(options);
		});
		try {
			watcher.markActive();
			let checked = false;
			const check = watcher.check().finally(() => {
				checked = true;
			});
			await withTimeout(settling.promise, 5_000, "the check never waited out the background work");
			await session.dispose();
			const waitingAfterDispose = !checked;
			finish.resolve();
			await withTimeout(check, 5_000, "the check did not resume once the background work ended");
			expect({ waitingAfterDispose, frames }).toEqual({ waitingAfterDispose: true, frames: [] });
		} finally {
			finish.resolve();
		}
	});
});

describe("RPC session settlement over RpcClient", () => {
	let client: RpcClient;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-settle-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "settle-hold-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
	});

	afterEach(async () => {
		await client?.stop();
		await removeWithRetries(directory);
	});

	test("waitForSettled resolves after abort drops an admitted prompt before agent_start", async () => {
		await client.start();
		let agentStarted = false;
		const startHeld = Promise.withResolvers<void>();
		const promptResultGate = Promise.withResolvers<RpcPromptResultFrame>();
		const frameLog: string[] = [];
		let promptId = "";

		const unsubEvent = client.onEvent(event => {
			if (event.type === "agent_start") agentStarted = true;
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "start held") startHeld.resolve();
		});
		const unsubPromptResult = client.onPromptResult(result => {
			frameLog.push(`prompt_result:${result.id ?? ""}`);
			if (result.id === promptId) promptResultGate.resolve(result);
		});
		const unsubSettled = client.onSessionSettled(() => {
			frameLog.push("session_settled");
		});

		try {
			promptId = await client.prompt("hold-start: abort me");
			await withTimeout(startHeld.promise, 10_000, "before_agent_start hold notice never arrived");
			expect((await client.getState()).isSettled).toBe(false);
			expect(agentStarted).toBe(false);

			const settled = client.waitForSettled(3000);
			// Ensure waitForSettled's own get_state has already been answered before aborting.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			await client.abort();
			const result = await withTimeout(promptResultGate.promise, 2_000, "aborted prompt_result never arrived");
			expect(result).toMatchObject({ id: promptId, status: "aborted" });

			await settled;
			expect(agentStarted).toBe(false);
			expect(frameLog).toEqual([`prompt_result:${promptId}`, "session_settled"]);
		} finally {
			unsubEvent();
			unsubSession();
			unsubPromptResult();
			unsubSettled();
		}
	}, 30_000);

	// An RPC abort holds a follow-up queued during the aborted run while the session is idle, so
	// get_state reports the session busy; the host then empties the queue without a run starting.
	test.each<[string, () => Promise<unknown>, unknown]>([
		["remove_queued_message", () => client.removeQueuedMessage("keep me queued", "followUp"), { removed: true }],
		[
			"abort_and_restore_queue",
			() => client.abortAndRestoreQueue(),
			{ steering: [], followUp: [{ text: "keep me queued" }] },
		],
	])(
		"waitForSettled resolves after %s empties a follow-up the abort held",
		async (_command, emptyQueue, emptied) => {
			await client.start();
			let abortSent = false;
			let agentStartedAfterAbort = false;
			let actionSent = false;
			let settledBeforeAction = false;
			let settledAfterAction = false;
			const turnStarted = Promise.withResolvers<void>();

			const unsubEvent = client.onEvent(event => {
				if (event.type === "turn_start") turnStarted.resolve();
				else if (event.type === "agent_start" && abortSent) agentStartedAfterAbort = true;
			});
			const unsubSettled = client.onSessionSettled(() => {
				if (actionSent) settledAfterAction = true;
				else settledBeforeAction = true;
			});

			try {
				await client.prompt("start a long turn");
				await withTimeout(turnStarted.promise, 10_000, "the long turn never started");
				await client.followUp("keep me queued");
				abortSent = true;
				await client.abort();
				expect(await client.getState()).toMatchObject({ isSettled: false, queuedMessageCount: 1 });

				const settled = client.waitForSettled(3000);
				// Ensure waitForSettled's own get_state has already been answered before emptying the queue.
				expect((await client.getState()).isSettled).toBe(false);
				void settled.catch(() => {});

				// Set before sending: the client can read the response and the session_settled behind it in one chunk.
				actionSent = true;
				expect(await emptyQueue()).toEqual(emptied);
				await settled;
				expect(settledBeforeAction).toBe(false);
				expect(settledAfterAction).toBe(true);
				expect(agentStartedAfterAbort).toBe(false);
			} finally {
				unsubEvent();
				unsubSettled();
			}
		},
		30_000,
	);

	// An extension's agent-attributed follow-up counts toward queuedMessageCount (and keeps
	// isSettled false) without appearing in the user-only queue_update snapshot; clearing it on
	// an idle session via abort_and_restore_queue emits neither queue_update nor agent_end.
	test("waitForSettled resolves after abort_and_restore_queue clears an agent-attributed follow-up the abort held", async () => {
		await client.start();
		let abortSent = false;
		let agentStartedAfterAbort = false;
		let actionSent = false;
		let settledBeforeAction = false;
		let settledAfterAction = 0;
		const followUpQueued = Promise.withResolvers<void>();

		const unsubEvent = client.onEvent(event => {
			if (event.type === "agent_start" && abortSent) agentStartedAfterAbort = true;
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "agent followup queued") followUpQueued.resolve();
		});
		const unsubSettled = client.onSessionSettled(() => {
			if (actionSent) settledAfterAction++;
			else settledBeforeAction = true;
		});

		try {
			await client.prompt("start a long turn agent-followup");
			await withTimeout(followUpQueued.promise, 10_000, "agent follow-up was never queued");
			abortSent = true;
			await client.abort();
			expect(await client.getState()).toMatchObject({ isSettled: false, queuedMessageCount: 1 });

			const settled = client.waitForSettled(3000);
			// Ensure waitForSettled's own get_state has already been answered before clearing the queue.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			// Set before sending: the client can read the response and the session_settled behind it in one chunk.
			actionSent = true;
			expect(await client.abortAndRestoreQueue()).toEqual({ steering: [], followUp: [] });
			await settled;
			expect(settledBeforeAction).toBe(false);
			expect(settledAfterAction).toBe(1);
			expect(agentStartedAfterAbort).toBe(false);
		} finally {
			unsubEvent();
			unsubSession();
			unsubSettled();
		}
	}, 30_000);

	// RPC has no `resume` command; its nearest entry to a continuation is the queued-message drain.
	// A follow-up sent to an idle session starts that drain: a continuation that streams before
	// agent_start while its usage preflight runs. When the host takes the follow-up back, the
	// preflight is cancelled with its only queued input: the continuation ends with no run, and
	// no agent_end follows.
	test("waitForSettled resolves after remove_queued_message ends a queued-message drain held in the usage preflight", async () => {
		await client.start();
		const followUp = "hold-preflight: take me back";
		let followUpSent = false;
		let removalSent = false;
		let agentStartedAfterFollowUp = false;
		let settledBeforeRemoval = false;
		let settledAfterRemoval = false;
		const firstRunSettled = Promise.withResolvers<void>();
		const preflightHeld = Promise.withResolvers<void>();

		const unsubEvent = client.onEvent(event => {
			if (event.type === "agent_start" && followUpSent) agentStartedAfterFollowUp = true;
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "preflight held") preflightHeld.resolve();
		});
		const unsubSettled = client.onSessionSettled(() => {
			if (removalSent) settledAfterRemoval = true;
			else if (followUpSent) settledBeforeRemoval = true;
			else firstRunSettled.resolve();
		});

		try {
			// A finished turn leaves an assistant tail, which the idle drain continues from.
			await client.prompt("say hello");
			// That run's own stretch closes first, so a later session_settled belongs to the drain.
			await withTimeout(firstRunSettled.promise, 10_000, "the first run never settled");

			followUpSent = true;
			await client.followUp(followUp);
			await withTimeout(preflightHeld.promise, 10_000, "the drain never reached the usage preflight");
			// The follow-up is still queued and no background work is pending: its drain streams before agent_start.
			expect(await client.getState()).toMatchObject({
				isSettled: false,
				isStreaming: true,
				queuedMessageCount: 1,
				hasPendingAsyncWork: false,
			});
			expect(agentStartedAfterFollowUp).toBe(false);

			const settled = client.waitForSettled(3000);
			// Ensure waitForSettled's own get_state has already been answered before taking the follow-up back.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			// Set before sending: the client can read the response and the session_settled behind it in one chunk.
			removalSent = true;
			expect(await client.removeQueuedMessage(followUp, "followUp")).toEqual({ removed: true });
			await settled;
			expect(settledBeforeRemoval).toBe(false);
			expect(settledAfterRemoval).toBe(true);
			expect(agentStartedAfterFollowUp).toBe(false);
			expect(await client.getState()).toMatchObject({ isSettled: true, isStreaming: false, queuedMessageCount: 0 });
		} finally {
			unsubEvent();
			unsubSession();
			unsubSettled();
		}
	}, 30_000);

	// The fixture's before_agent_start handler could switch the model, so a drain's first usage check only holds: its
	// answer neither refuses the run nor marks the route checked. Step 4 of the admission point checks the route afresh
	// after the batch's preparation, and refuses.
	test("waitForSettled resolves after step 4 refuses a dequeued drain", async () => {
		await client.start();
		const followUp = "refuse-step4: refuse me at the model call";
		let followUpSent = false;
		const agentStarted = Promise.withResolvers<void>();
		let agentEndedAfterFollowUp = false;
		const firstRunSettled = Promise.withResolvers<void>();
		const unsubEvent = client.onEvent(event => {
			if (!followUpSent) return;
			if (event.type === "agent_start") agentStarted.resolve();
			if (event.type === "agent_end") agentEndedAfterFollowUp = true;
		});
		const unsubSettled = client.onSessionSettled(() => {
			if (!followUpSent) firstRunSettled.resolve();
		});
		try {
			await client.prompt("say hello");
			await withTimeout(firstRunSettled.promise, 10_000, "the first run never settled");

			followUpSent = true;
			await client.followUp(followUp);
			// The drain's run starts: its batch was dequeued and prepared before step 4 refused it.
			await withTimeout(agentStarted.promise, 10_000, "the drain's run never started");
			await client.waitForSettled(10_000);
			expect(agentEndedAfterFollowUp).toBe(true);
			const state = await client.getState();
			expect(state).toMatchObject({ isSettled: true, isStreaming: false, queuedMessageCount: 0 });
			const messages = await client.getMessages();
			expect(messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorMessage: expect.stringContaining("Usage preflight blocked: reserve reached for"),
			});
		} finally {
			unsubEvent();
			unsubSettled();
		}
	}, 30_000);

	test("a removal during step 4's hold, once the drain's batch is dequeued, changes nothing and leaves no queued message counted", async () => {
		await client.start();
		const followUp = "hold-step4: keep me at the model call";
		let followUpSent = false;
		let agentStartedAfterFollowUp = false;
		const firstRunSettled = Promise.withResolvers<void>();
		const step4Held = Promise.withResolvers<void>();
		const unsubEvent = client.onEvent(event => {
			if (event.type === "agent_start" && followUpSent) agentStartedAfterFollowUp = true;
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "step4 held") step4Held.resolve();
		});
		const unsubSettled = client.onSessionSettled(() => {
			if (!followUpSent) firstRunSettled.resolve();
		});
		try {
			await client.prompt("say hello");
			await withTimeout(firstRunSettled.promise, 10_000, "the first run never settled");

			followUpSent = true;
			await client.followUp(followUp);
			await withTimeout(step4Held.promise, 10_000, "the drain never reached step 4");
			// The batch is the run's input now: the run started and nothing is queued.
			expect(agentStartedAfterFollowUp).toBe(true);
			const held = { isSettled: false, isStreaming: true, queuedMessageCount: 0 };
			expect(await client.getState()).toMatchObject(held);

			expect(await client.removeQueuedMessage(followUp, "followUp")).toEqual({ removed: false });
			expect(await client.getState()).toMatchObject(held);

			// The abort ends the hold and the run, and hands the undelivered batch back to the queue, as every abort
			// does; the session settles once that follow-up is removed.
			await client.abort();
			const settled = client.waitForSettled(10_000);
			expect(await client.removeQueuedMessage(followUp, "followUp")).toEqual({ removed: true });
			await settled;
			expect(await client.getState()).toMatchObject({ isSettled: true, isStreaming: false, queuedMessageCount: 0 });
		} finally {
			unsubEvent();
			unsubSession();
			unsubSettled();
		}
	}, 30_000);

	// A switch moves the queues aside while it loads its target; a rejected cwd change rolls it back
	// and restores them. A stretch that only a held follow-up keeps busy must not settle meanwhile.
	test("waitForSettled waits out a switch_session that rolls back a rejected cwd and settles once the restored follow-up is removed", async () => {
		const otherProject = path.join(directory, "other-project");
		await fs.mkdir(otherProject, { recursive: true });
		const target = SessionManager.create(otherProject, path.join(directory, "other-sessions"));
		target.appendMessage({ role: "user", content: "target", timestamp: 1 });
		await target.ensureOnDisk();
		await target.flush();
		await target.close();
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("the target session was not written");

		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "settle-hold-rpc-agent.ts")],
			cwd: directory,
			env: {
				PI_CODING_AGENT_DIR: directory,
				PI_NO_TITLE: "1",
				SETTLE_HOLD_PERSIST: "1",
				SETTLE_HOLD_SLOW_LOAD_MS: "300",
			},
		});
		await client.start();
		type Phase = "setup" | "switching" | "switched" | "removing";
		let phase: Phase = "setup";
		const settledIn: Phase[] = [];
		let abortSent = false;
		let agentStartedAfterAbort = false;
		const turnStarted = Promise.withResolvers<void>();

		const unsubEvent = client.onEvent(event => {
			if (event.type === "turn_start") turnStarted.resolve();
			else if (event.type === "agent_start" && abortSent) agentStartedAfterAbort = true;
		});
		const unsubSettled = client.onSessionSettled(() => {
			settledIn.push(phase);
		});

		try {
			await client.prompt("start a long turn");
			await withTimeout(turnStarted.promise, 10_000, "the long turn never started");
			await client.followUp("keep me queued");
			abortSent = true;
			await client.abort();
			expect(await client.getState()).toMatchObject({ isSettled: false, queuedMessageCount: 1 });

			const settled = client.waitForSettled(3000);
			// Ensure waitForSettled's own get_state has already been answered before switching.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			phase = "switching";
			expect(await client.switchSession(targetFile)).toEqual({ cancelled: true });
			phase = "switched";
			expect(settledIn).toEqual([]);
			expect(await client.getState()).toMatchObject({ isSettled: false, queuedMessageCount: 1 });

			// Set before sending: the client can read the response and the session_settled behind it in one chunk.
			phase = "removing";
			expect(await client.removeQueuedMessage("keep me queued", "followUp")).toEqual({ removed: true });
			await settled;
			expect((await client.getState()).isSettled).toBe(true);
			expect(settledIn).toEqual(["removing"]);
			expect(agentStartedAfterAbort).toBe(false);
		} finally {
			unsubEvent();
			unsubSettled();
		}
	}, 30_000);

	// A switch adopts the target's journaled goal after AgentSession's transition has ended: the goal
	// reconcile notifies extensions (goal_updated) before the handler closes the detached run's prompt.
	// A re-check armed by the busy answer must not settle the session while that hook holds the switch.
	test("waitForSettled after a switch_session that a goal_updated hook holds sees the detached prompt's aborted prompt_result first", async () => {
		const target = SessionManager.create(await fs.realpath(directory), path.join(directory, "saved-sessions"));
		target.appendMessage({ role: "user", content: "target", timestamp: 1 });
		target.appendModeChange("goal_paused", {
			goal: {
				id: "held-goal",
				objective: "hold-goal: adopted by the switch",
				status: "paused",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: 1,
				updatedAt: 1,
			},
		});
		await target.ensureOnDisk();
		await target.flush();
		await target.close();
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("the target session was not written");

		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "settle-hold-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", SETTLE_HOLD_PERSIST: "1" },
		});
		await client.start();
		const turnStarted = Promise.withResolvers<void>();
		const goalHookHeld = Promise.withResolvers<void>();
		const frameLog: string[] = [];

		const unsubEvent = client.onEvent(event => {
			if (event.type === "turn_start") turnStarted.resolve();
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "goal hook held") goalHookHeld.resolve();
		});
		const unsubPromptResult = client.onPromptResult(result => {
			frameLog.push(`prompt_result:${result.id ?? ""}:${result.status}`);
		});
		const unsubSettled = client.onSessionSettled(() => {
			frameLog.push("session_settled");
		});

		try {
			const promptId = await client.prompt("start a long turn");
			await withTimeout(turnStarted.promise, 10_000, "the long turn never started");
			expect((await client.getState()).isSettled).toBe(false);

			const settled = client.waitForSettled(10_000);
			// Ensure waitForSettled's own get_state has already been answered before switching.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			const switched = client.switchSession(targetFile);
			void switched.catch(() => {});
			// The fixture's hook notifies only after a settle check due when it began could have written its frame.
			await withTimeout(goalHookHeld.promise, 10_000, "the adopted goal's goal_updated hook never ran");
			// abort_branch_summary overtakes the serialized switch and releases the hook.
			await client.abortBranchSummary();
			expect(await switched).toEqual({ cancelled: false });
			await settled;
			expect(frameLog).toEqual([`prompt_result:${promptId}:aborted`, "session_settled"]);
		} finally {
			unsubEvent();
			unsubSession();
			unsubPromptResult();
			unsubSettled();
		}
	}, 30_000);
});

/** A prompt_result or session_settled frame, as the client received it. */
type RecordedFrame =
	| Pick<RpcPromptResultFrame, "type" | "id" | "status" | "agentInvoked" | "sessionSettled">
	| { type: "session_settled" };

describe("RPC session changes over RpcClient", () => {
	let client: RpcClient | undefined;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-session-change-"));
	});

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		await removeWithRetries(directory);
	});

	async function startClient(env: Record<string, string> = {}): Promise<RpcClient> {
		const started = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "session-change-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", ...env },
		});
		client = started;
		await started.start();
		return started;
	}

	/**
	 * Records every prompt_result and session_settled in arrival order. `reported(id)`, `noticed(message)` and
	 * `settled()` resolve once that prompt's result, that fixture notice or a session_settled has arrived, also
	 * when it arrived before the call.
	 */
	function watchFrames(rpc: RpcClient) {
		const frames: RecordedFrame[] = [];
		const arrivals = new Map<string, PromiseWithResolvers<void>>();
		const arrival = (key: string): PromiseWithResolvers<void> => {
			let entry = arrivals.get(key);
			if (!entry) {
				entry = Promise.withResolvers<void>();
				arrivals.set(key, entry);
			}
			return entry;
		};
		const unsubscribers = [
			rpc.onPromptResult(({ type, id, status, agentInvoked, sessionSettled }) => {
				frames.push({ type, id, status, agentInvoked, sessionSettled });
				arrival(`prompt_result:${id ?? ""}`).resolve();
			}),
			rpc.onSessionSettled(() => {
				frames.push({ type: "session_settled" });
				arrival("session_settled").resolve();
			}),
			rpc.onSessionEvent(event => {
				if (event.type === "notice") arrival(`notice:${event.message}`).resolve();
			}),
		];
		const arrived = (key: string, what: string): Promise<void> =>
			withTimeout(arrival(key).promise, 10_000, `${what} never arrived`);
		return {
			frames,
			reported: (id: string) => arrived(`prompt_result:${id}`, `the prompt_result of ${id}`),
			noticed: (message: string) => arrived(`notice:${message}`, `the fixture notice "${message}"`),
			settled: () => arrived("session_settled", "session_settled"),
			[Symbol.dispose]: () => {
				for (const unsubscribe of unsubscribers) unsubscribe();
			},
		};
	}

	/**
	 * While a fixture hook holds a session change, get_state answers busy and waitForSettled() waits. Releasing the
	 * hook lets the change end: waitForSettled() resolves at a session_settled, and get_state then reads settled.
	 */
	async function expectBusyUntilReleased(rpc: RpcClient, frames: readonly RecordedFrame[]): Promise<void> {
		expect((await rpc.getState()).isSettled).toBe(false);
		let framesAtSettle: RecordedFrame[] | undefined;
		const settled = rpc.waitForSettled(5_000).then(() => {
			framesAtSettle = [...frames];
		});
		void settled.catch(() => {});
		// Ensure waitForSettled's own get_state has already been answered before releasing the change.
		expect((await rpc.getState()).isSettled).toBe(false);
		expect(framesAtSettle).toBeUndefined();

		await rpc.abortBranchSummary();
		await settled;
		expect(framesAtSettle?.at(-1)).toEqual({ type: "session_settled" });
		expect((await rpc.getState()).isSettled).toBe(true);
	}

	// Stands in for upstream's two `/session delete` rows, which the fork cannot reach: its RPC `/session delete`
	// only drops the session file. An extension's change made after its command returned, held in its setup step
	// after the transition has ended: no admitted submission and no transition covers it, only the settlement hold
	// of the change itself, and the RPC command queue does not order a get_state behind it.
	test("waitForSettled waits out newSession({ setup }) from a kept extension context held in setup after its transition ended, and settles once", async () => {
		const rpc = await startClient({ SESSION_CHANGE_HOLD: "setup" });
		using watch = watchFrames(rpc);
		const before = await rpc.getState();
		const keepId = await rpc.prompt("/keep-context");
		await watch.reported(keepId);
		// With no hold open, the fixture starts the change from the kept context; its setup step holds it.
		await rpc.abortBranchSummary();
		await watch.noticed("change held");

		await expectBusyUntilReleased(rpc, watch.frames);
		expect(watch.frames).toMatchObject([
			{ type: "prompt_result", id: keepId, status: "completed", agentInvoked: false },
			{ type: "session_settled" },
		]);
		expect((await rpc.getState()).sessionId).not.toBe(before.sessionId);
	}, 30_000);

	// An extension's change made after its command returned: no command or admitted submission covers it. It detaches
	// the live run, so the run's prompt is closed as aborted once setup() has run, after the transition has ended.
	test("waitForSettled waits out newSession({ setup }) from a kept extension context that detaches a live run, and settles after the run's aborted prompt_result", async () => {
		const rpc = await startClient({ SESSION_CHANGE_HOLD: "switch" });
		using watch = watchFrames(rpc);
		const keepId = await rpc.prompt("/keep-context");
		await watch.reported(keepId);
		const turnStarted = Promise.withResolvers<void>();
		const unsubscribe = rpc.onEvent(event => {
			if (event.type === "turn_start") turnStarted.resolve();
		});
		const liveId = await rpc.prompt("start a long turn");
		await withTimeout(turnStarted.promise, 10_000, "the long turn never started").finally(unsubscribe);
		// With no hold open, the fixture starts the change from the kept context; session_switch holds it after the
		// live run is detached, inside the transition.
		await rpc.abortBranchSummary();
		await watch.noticed("change held");

		await expectBusyUntilReleased(rpc, watch.frames);
		expect(watch.frames).toMatchObject([
			{ type: "prompt_result", id: keepId, status: "completed", agentInvoked: false },
			{ type: "prompt_result", id: liveId, status: "aborted", agentInvoked: true },
			{ type: "session_settled" },
		]);
	}, 30_000);

	// get_state is serial behind switch_session, so the answer during its transition is the sessionSettled of a
	// prompt_result written then: a /wait-gate command that the fixture releases while the switch is held reports
	// locally, once its admitted submission has ended.
	test("a prompt_result written while a switch_session is held reads sessionSettled: false, and one session_settled follows the switch", async () => {
		const target = SessionManager.create(await fs.realpath(directory), path.join(directory, "saved-sessions"));
		target.appendMessage({ role: "user", content: "target", timestamp: 1 });
		await target.ensureOnDisk();
		await target.flush();
		await target.close();
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("the target session was not written");

		const rpc = await startClient();
		using watch = watchFrames(rpc);
		const commandId = await rpc.prompt("/wait-gate");
		await watch.noticed("command held");
		const switched = rpc.switchSession(targetFile);
		void switched.catch(() => {});
		await watch.noticed("change held");
		// The oldest hold is the command's: it returns while session_before_switch still holds the switch.
		await rpc.abortBranchSummary();
		await watch.reported(commandId);
		expect(watch.frames).toEqual([
			{ type: "prompt_result", id: commandId, status: "completed", agentInvoked: false, sessionSettled: false },
		]);

		// The switch writes available_commands_update just before its response.
		const afterRelease: string[] = [];
		const unsubscribers = [
			rpc.onAvailableCommandsUpdate(() => afterRelease.push("available_commands_update")),
			rpc.onSessionSettled(() => afterRelease.push("session_settled")),
		];
		try {
			await rpc.abortBranchSummary();
			expect(await switched).toEqual({ cancelled: false });
			await watch.settled();
			expect((await rpc.getState()).isSettled).toBe(true);
		} finally {
			for (const unsubscribe of unsubscribers) unsubscribe();
		}
		expect(watch.frames).toEqual([
			{ type: "prompt_result", id: commandId, status: "completed", agentInvoked: false, sessionSettled: false },
			{ type: "session_settled" },
		]);
		expect(afterRelease.indexOf("available_commands_update")).toBeGreaterThanOrEqual(0);
		expect(afterRelease.indexOf("available_commands_update")).toBeLessThan(afterRelease.indexOf("session_settled"));
	}, 30_000);

	// Guard: the command runs inside its prompt's admitted submission, which reads busy without the session change.
	test("waitForSettled waits out an extension's new session made while its command runs, and settles after the command's prompt_result", async () => {
		const rpc = await startClient();
		using watch = watchFrames(rpc);
		const before = await rpc.getState();
		const commandId = await rpc.prompt("/new-session-now");
		await watch.noticed("change held");

		await expectBusyUntilReleased(rpc, watch.frames);
		expect(watch.frames).toMatchObject([
			{ type: "prompt_result", id: commandId, status: "completed", agentInvoked: false },
			{ type: "session_settled" },
		]);
		expect((await rpc.getState()).sessionId).not.toBe(before.sessionId);
	}, 30_000);
});
