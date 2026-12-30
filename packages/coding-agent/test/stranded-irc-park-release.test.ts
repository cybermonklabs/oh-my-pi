/**
 * A finished subagent whose wake turn its route stops parks while the IRC bus holds the messages it handed back until
 * the cooldown ends. The turn sends no request on the cooling route, and the parked session is released: what the
 * bus holds for the cooldown (the messages and a timer for the cooldown's end) does not keep the session, its
 * transcript or what it was built from in memory.
 *
 * A timer keeps every async-context store of the context it is armed in, not the log context alone. The hand-back
 * runs inside whatever delivered the waking message, so here that message also comes from a peer's tool call: from a
 * peer session's real agent loop, and as a send inside `runInToolCall` beside the same send outside one. The finished
 * peer is released too. The other timers armed for an agent that parks or finishes, the lifecycle's idle timer and
 * the warning a refused close's held transcript repeats, keep nothing of the tool call that armed them either, nor
 * does the bus's wait for a session that refused a replayed held message while a transition changes its
 * conversation. Each row that reads a release after such a timer or wait was armed in a tool call first arms a timer
 * or a promise reaction of its own in the same context, and reads that it keeps the same object until it is cleared
 * or runs: the reading can see what one armed there keeps.
 *
 * The bus's warnings about a held message name the held conversation's session id, its recipient and its sender as
 * fields of their own: the bus's timer does not run in the subagent's log context.
 *
 * The subagent's session is built as the task tool builds one, through the SDK, and is held here only weakly.
 *
 * Real timers, on purpose (the exception `ts-no-test-timers` names): what this file guards is the bus's platform
 * timer for the cooldown's end, armed while the row runs, and a collection clears a weak reference only after the
 * current task ends (`helpers/gc`). Fake timers would also stop the timers each turn of the session runs on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	type AgentTool,
	executingToolCallId,
	runInToolCall,
	toolExecutionOnChain,
} from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, transitionRefusalReason } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { IrcSessionDelivery } from "@oh-my-pi/pi-coding-agent/session/session-instance";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";
import { lastRouteStopOf, OK, type RouteRequest, SOL_ROUTE, turn, useRouteRows } from "./helpers/model-route-rows";
import { assistant, installFullDisk } from "./helpers/refusing-session-stores";
import { createSessionDefaults } from "./helpers/session-defaults";

const rows = useRouteRows({ name: "stranded-irc-park-release" });

const AGENT_ID = "CooledSub";
const PEER_ID = "Peer";
const PARENT_ID = "Main";
const QUESTION = "PEER-QUESTION-DURING-COOLDOWN";
/** Past `retry.maxDelayMs` (50 ms here), so the wake turn stops; longer than the row, so the bus's timer stays armed. */
const COOLDOWN_MS = 60 * 60_000;
/** The tool call id the peer's send runs under in the `runInToolCall` rows. */
const PEER_CALL_ID = "peer-irc-send";
/** The tool call id a send that replays held messages runs under, in the admission row. */
const REPLAY_CALL_ID = "replaying-send";
/** How long a control reads its own timer's target as kept: many collections, well inside the row's budget. */
const KEPT_READ_MS = 2_000;
/** The session id of the conversation that took the held message, in the warning rows. */
const HELD_JOURNAL = "held-journal";
const NOTICE_NOT_DELIVERED = "IrcBus: a held message's notice was not delivered";
const WRITE_NOT_TAKEN = "IrcBus: a held message's recipient could not take its write";
/** Logged by the warning rows on the replay's way to the recipient, in the log context the replay runs in. */
const REPLAY_PROBE = "stranded-irc-park-release: the replay asks for the recipient";
/** Logged by the warning rows inside a log context of their own: the sink reads a context's session id. */
const CONTROL_RECORD = "stranded-irc-park-release: a record inside a log context";

/** Polls until `done` holds or `ms` passed; returns whether it holds. */
async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(5);
	}
	return true;
}

async function unexpectedRevive(): Promise<never> {
	throw new Error("no revival expected while the route stops it");
}

/** A timer callback that closes over nothing. */
const NOOP = (): void => {};

/**
 * The controls' own timer or promise reaction, armed in the context under test ({@link armControlTimer},
 * {@link armControlReaction}). Module-level, so that no closure of a row keeps what that context reaches: only the
 * timer's or the reaction's async context can.
 */
const control: { timer?: NodeJS.Timeout; gate?: PromiseWithResolvers<void> } = {};

/** Arms the control's timer in the current async context: it keeps every store of it until it is cleared. */
function armControlTimer(): void {
	clearTimeout(control.timer);
	control.timer = setTimeout(NOOP, COOLDOWN_MS);
	control.timer.unref?.();
}

function clearControlTimer(): void {
	clearTimeout(control.timer);
	control.timer = undefined;
}

/** Arms the control's reaction to a pending promise in the current async context: it keeps it until it runs. */
function armControlReaction(): void {
	control.gate?.resolve();
	control.gate = Promise.withResolvers<void>();
	void control.gate.promise.then(NOOP);
}

/** The stopped subagent, as the row reads it once the turn handed its message back. */
interface Stopped {
	/** Held weakly: the row reads only whether a collection cleared them. */
	session: WeakRef<AgentSession>;
	sessionManager: WeakRef<SessionManager>;
	requests: RouteRequest[];
	stopCode: string | undefined;
	handedBack: boolean;
	ircWakesPending: boolean;
}

/** As {@link Stopped}, once a peer's message woke the subagent; the peer is finished (disposed or parked). */
interface PeerWoken extends Stopped {
	peer: WeakRef<AgentSession>;
	peerAgent: WeakRef<object>;
	/** The send's receipt outcomes. */
	receipts: string[];
	/** Per hand-back to the bus: whether it ran inside the peer's tool call (that execution on its async chain). */
	inPeerCall: boolean[];
}

describe("a finished subagent parked while the bus holds its messages for a route's cooldown", () => {
	let bus: IrcBus;
	/** The subagent's session, for a row that fails before it parks. */
	let left: WeakRef<AgentSession> | undefined;
	/** The peer's session, for a row that fails before the peer finishes. */
	let leftPeer: WeakRef<AgentSession> | undefined;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		bus = IrcBus.global() as IrcBus;
	});

	afterEach(async () => {
		clearControlTimer();
		if (AgentRegistry.global().get(AGENT_ID)?.status !== "parked") await left?.deref()?.dispose();
		left = undefined;
		if (AgentRegistry.global().get(PEER_ID)?.status !== "parked") await leftPeer?.deref()?.dispose();
		leftPeer = undefined;
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
		AgentStorage.close();
	});

	/** A subagent session started as the task tool starts one: through the SDK, under its parent. */
	function startSubagent(agentId: string) {
		return createAgentSession({
			cwd: rows.dir,
			agentDir: rows.dir,
			authStorage: rows.authStorage,
			modelRegistry: rows.registry,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 1, "retry.maxDelayMs": 50 }),
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			hasUI: false,
			model: rows.sol,
			agentId,
			parentAgentId: PARENT_ID,
			taskDepth: 1,
		} as CreateAgentSessionOptions);
	}

	/** Registers the parent (and, with `parkedPeer`, the peer as a parked subagent with no session). */
	function registerParent(parkedPeer: boolean): void {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		if (!parkedPeer) return;
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: null,
			status: "parked",
		});
	}

	/** The subagent, idle, with its route cooling for {@link COOLDOWN_MS}; its requests are recorded. */
	async function cooledSubagent(): Promise<{ live: AgentSession; requests: RouteRequest[] }> {
		const created = await startSubagent(AGENT_ID);
		// Records each request; unlike `rows.start`, the rows' cleanup does not keep the session.
		const { live, requests } = rows.record(created.session);
		left = new WeakRef(live);
		AgentRegistry.global().setStatus(AGENT_ID, "idle");
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + COOLDOWN_MS, "error: 429 rate limited");
		return { live, requests };
	}

	/** Once the subagent's wake turn ended on its route stop: whether it handed the message back to the bus. */
	async function afterStop(live: AgentSession): Promise<boolean> {
		expect(await waitFor(() => lastRouteStopOf(live) !== undefined, 10_000)).toBe(true);
		await live.waitForIdle();
		return waitFor(() => bus.hasPendingDeliveries(AGENT_ID), 2_000);
	}

	/** What the row reads of the stopped subagent `live`; only weak references to it. */
	function stoppedOf(live: AgentSession, requests: RouteRequest[], handedBack: boolean): Stopped {
		return {
			session: new WeakRef(live),
			sessionManager: new WeakRef(live.sessionManager as SessionManager),
			requests,
			stopCode: lastRouteStopOf(live)?.code,
			handedBack,
			ircWakesPending: live.ircWakesPending,
		};
	}

	/**
	 * Starts the cooled subagent; the peer's message wakes a turn, and this returns once the turn ended on its route
	 * stop and handed the message back. Kept out of the row's body, so that no local of the row keeps the session.
	 */
	async function stopped(): Promise<Stopped> {
		registerParent(true);
		const { live, requests } = await cooledSubagent();
		const message: IrcMessage = { id: "m1", from: PEER_ID, to: AGENT_ID, body: QUESTION, ts: Date.now() };
		expect(await live.deliverIrcMessage(message)).toBe("woken");
		return stoppedOf(live, requests, await afterStop(live));
	}

	/**
	 * Runs `run` while watching the bus's hand-backs to the subagent: records for each whether `inPeerCall` holds then,
	 * and with `controlTimer`, arms the control's timer in its context ({@link armControlTimer}).
	 */
	async function watchingHandBacks<T>(
		inPeerCall: () => boolean,
		controlTimer: boolean,
		run: () => Promise<T>,
	): Promise<{ result: T; inPeerCall: boolean[] }> {
		const seen: boolean[] = [];
		const original = bus.holdUndelivered;
		bus.holdUndelivered = function (to, messages, stop) {
			if (to === AGENT_ID) {
				seen.push(inPeerCall());
				if (controlTimer) armControlTimer();
			}
			return original.call(this, to, messages, stop);
		};
		try {
			return { result: await run(), inPeerCall: seen };
		} finally {
			bus.holdUndelivered = original;
		}
	}

	/**
	 * A peer session's real agent loop: its first reply calls a tool that sends the cooled subagent its question; the
	 * subagent's wake turn stops and hands it back inside that tool call; then the peer is disposed. The control's
	 * timer is armed where the bus takes the hand-back.
	 */
	async function peerToolCallWake(): Promise<PeerWoken> {
		registerParent(true);
		const { live, requests } = await cooledSubagent();
		const receipts: string[] = [];
		const call: { id?: string } = {};
		const sendTool: AgentTool = {
			name: "send_peer",
			label: "Send",
			description: "Sends the peer's question",
			parameters: type({ "note?": "string" }),
			execute: async () => {
				call.id = executingToolCallId();
				const receipt = await IrcBus.global().send({ from: PEER_ID, to: AGENT_ID, body: QUESTION });
				receipts.push(receipt.outcome);
				return { content: [{ type: "text" as const, text: `sent: ${receipt.outcome}` }], details: {} };
			},
		};
		const model = rows.opus;
		const agent = new Agent({
			getApiKey: m => `${m.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [sendTool], messages: [] },
			convertToLlm,
			streamFn: rows.recorder(
				(_m, attempt) =>
					attempt === 1 ? { content: [{ type: "toolCall", name: "send_peer", arguments: {} }] } : OK,
				"agent",
				{ requests: [], calls: [], run: () => 0 },
			),
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 1 });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const peer = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: rows.registry,
		});
		leftPeer = new WeakRef(peer);
		const peerAgent = new WeakRef<object>(agent);
		const { result: handedBack, inPeerCall } = await watchingHandBacks(
			() => call.id !== undefined && toolExecutionOnChain(peerAgent.deref(), call.id) !== undefined,
			true,
			async () => {
				await turn(peer, "send the question");
				return afterStop(live);
			},
		);
		await peer.dispose();
		return { ...stoppedOf(live, requests, handedBack), peer: new WeakRef(peer), peerAgent, receipts, inPeerCall };
	}

	/**
	 * A peer subagent, started as the task tool starts one, sends the cooled subagent its question inside a tool call
	 * of its agent (`inTool`) or outside any; once the subagent's wake turn stopped and handed it back, the peer parks.
	 */
	async function peerSend(inTool: boolean): Promise<PeerWoken> {
		registerParent(false);
		const { live, requests } = await cooledSubagent();
		const peer = (await startSubagent(PEER_ID)).session;
		leftPeer = new WeakRef(peer);
		const peerAgent = new WeakRef<object>(peer.agent);
		const registry = AgentRegistry.global();
		registry.setStatus(PEER_ID, "running");
		const send = () => bus.send({ from: PEER_ID, to: AGENT_ID, body: QUESTION });
		const { result, inPeerCall } = await watchingHandBacks(
			() => toolExecutionOnChain(peerAgent.deref(), PEER_CALL_ID) !== undefined,
			false,
			async () => {
				const receipt = inTool ? await runInToolCall(peer.agent, PEER_CALL_ID, send) : await send();
				return { outcome: receipt.outcome, handedBack: await afterStop(live) };
			},
		);
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.adopt(PEER_ID, { idleTtlMs: 0, revive: unexpectedRevive });
		registry.setStatus(PEER_ID, "idle");
		await lifecycle.park(PEER_ID);
		expect(registry.get(PEER_ID)?.status).toBe("parked");
		expect(registry.get(PEER_ID)?.session).toBeNull();
		return {
			...stoppedOf(live, requests, result.handedBack),
			peer: new WeakRef(peer),
			peerAgent,
			receipts: [result.outcome],
			inPeerCall,
		};
	}

	/** Adopts the subagent with a short idle TTL; returns its status once it parked, or after two seconds. */
	async function parkedStatus(): Promise<string | undefined> {
		const registry = AgentRegistry.global();
		AgentLifecycleManager.global().adopt(AGENT_ID, { idleTtlMs: 15, revive: unexpectedRevive });
		registry.setStatus(AGENT_ID, "running");
		registry.setStatus(AGENT_ID, "idle");
		await waitFor(() => registry.get(AGENT_ID)?.status === "parked", 2_000);
		return registry.get(AGENT_ID)?.status;
	}

	/** Whether each of the finished peer and the parked subagent is collected; read while the bus holds the message. */
	async function released(run: PeerWoken): Promise<Record<string, boolean>> {
		return {
			peer: await collected(run.peer, COLLECT_DEADLINE_MS),
			peerAgent: await collected(run.peerAgent, COLLECT_DEADLINE_MS),
			session: await collected(run.session, COLLECT_DEADLINE_MS),
			sessionManager: await collected(run.sessionManager, COLLECT_DEADLINE_MS),
		};
	}

	const ALL_RELEASED = { peer: true, peerAgent: true, session: true, sessionManager: true };

	it("sends no request during the cooldown, and releases the parked session while the bus holds its message", async () => {
		// If this regresses, each parked subagent stays in memory with its whole transcript until its route's cooldown
		// ends (up to an hour), while the bus holds what it handed back: a task's finished subagents add up.
		const subagent = await stopped();
		expect(subagent.stopCode).toBe("model_cooldown");
		expect(subagent.requests).toEqual([]);
		expect(subagent.handedBack).toBe(true);
		expect(subagent.ircWakesPending).toBe(false);

		expect(await parkedStatus()).toBe("parked");
		expect(subagent.requests).toEqual([]);

		expect({
			session: await collected(subagent.session, COLLECT_DEADLINE_MS),
			sessionManager: await collected(subagent.sessionManager, COLLECT_DEADLINE_MS),
		}).toEqual({ session: true, sessionManager: true });
		// Read after the collections: the bus still holds the message for the cooldown's end, and no request went out.
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);
		expect(subagent.requests).toEqual([]);
	}, 60_000);

	it("releases a disposed peer whose tool call woke the cooled subagent, while the bus holds its message", async () => {
		// If this regresses, a peer whose tool call messaged a cooling subagent stays in memory, with its agent and its
		// conversation, until the cooldown ends (up to an hour): the bus's timer keeps the peer's tool execution.
		const run = await peerToolCallWake();
		expect(run.receipts).toEqual(["woken"]);
		expect(run.stopCode).toBe("model_cooldown");
		expect(run.requests).toEqual([]);
		expect(run.handedBack).toBe(true);
		expect(await parkedStatus()).toBe("parked");
		// Control: the timer this row armed where the bus took the hand-back keeps the peer's agent until it is cleared.
		const keptByControl = !(await collected(run.peerAgent, KEPT_READ_MS));
		clearControlTimer();
		const afterControl = await released(run);
		// Read after the collections: the bus still holds the message, and no request went out on the cooling route.
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);
		expect(run.requests).toEqual([]);
		expect({ inPeerCall: run.inPeerCall, keptByControl, released: afterControl }).toEqual({
			inPeerCall: [true],
			keptByControl: true,
			released: ALL_RELEASED,
		});
	}, 90_000);

	for (const inTool of [true, false]) {
		const how = inTool ? "inside a tool call of its agent" : "outside any tool call (the control)";
		it(`releases a parked peer whose send ${how} woke the cooled subagent, while the bus holds its message`, async () => {
			// If this regresses, a parked peer that messaged a cooling subagent from a tool stays in memory, with its
			// agent, until the cooldown ends: the bus's timer keeps the peer's tool execution.
			const run = await peerSend(inTool);
			expect(run.receipts).toEqual(["woken"]);
			expect(run.stopCode).toBe("model_cooldown");
			expect(run.requests).toEqual([]);
			expect(run.handedBack).toBe(true);
			expect(await parkedStatus()).toBe("parked");
			const afterPark = await released(run);
			expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);
			expect(run.requests).toEqual([]);
			expect({ inPeerCall: run.inPeerCall, released: afterPark }).toEqual({
				inPeerCall: [inTool],
				released: ALL_RELEASED,
			});
		}, 90_000);
	}
});

describe("the other timers armed for an agent that parks or finishes", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		clearControlTimer();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** Sets the adopted subagent idle inside a tool call of `caller`'s; returns `caller`, weakly. */
	async function idleInToolCall(): Promise<WeakRef<object>> {
		const caller = { name: "the tool call that set the agent idle" };
		await runInToolCall(caller, "set-idle", async () => {
			AgentRegistry.global().setStatus(AGENT_ID, "idle");
			armControlTimer();
		});
		return new WeakRef(caller);
	}

	it("arms the idle timer outside the tool call that set the agent idle", async () => {
		// If this regresses, whatever set a subagent idle (a peer's tool call, whose message woke it) stays in memory
		// until the subagent's idle TTL passes, or longer while it keeps renewing.
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		registry.register({
			id: AGENT_ID,
			displayName: "cooled",
			kind: "sub",
			parentId: PARENT_ID,
			session: null,
			status: "running",
		});
		AgentLifecycleManager.global().adopt(AGENT_ID, { idleTtlMs: COOLDOWN_MS, revive: unexpectedRevive });
		const caller = await idleInToolCall();
		// Control: the timer armed in the same tool call keeps the caller until it is cleared.
		const keptByControl = !(await collected(caller, KEPT_READ_MS));
		clearControlTimer();
		const afterControl = await collected(caller, COLLECT_DEADLINE_MS);
		// Read after the collections: the idle timer is armed, so the agent is idle and not parked.
		expect(registry.get(AGENT_ID)?.status).toBe("idle");
		expect({ keptByControl, released: afterControl }).toEqual({ keptByControl: true, released: true });
	}, 60_000);

	/** Closes `child`, which the store refuses, inside a tool call of `caller`'s; returns `caller`, weakly. */
	async function closeInToolCall(child: SessionManager): Promise<{ caller: WeakRef<object>; refused: boolean }> {
		const caller = { name: "the tool call that closed the session" };
		const refused = await runInToolCall(caller, "close", async () => {
			child.seal();
			const outcome = await child.close().then(
				() => false,
				() => true,
			);
			armControlTimer();
			return outcome;
		});
		return { caller: new WeakRef(caller), refused };
	}

	it("arms a refused close's held-transcript warning outside the tool call that closed the session", async () => {
		// If this regresses, whatever closed a session the store refused (a park, a tool call) stays in memory until
		// the store takes the transcript, which can be never.
		using dir = TempDir.createSync("@omp-park-release-held-");
		const childDir = path.join(dir.path(), "parent");
		const disk = installFullDisk(fpath => fpath.startsWith(childDir + path.sep), false);
		const child = await SessionManager.open(path.join(childDir, "Closed.jsonl"), undefined, undefined, {
			initialCwd: dir.path(),
		});
		child.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		child.appendMessage(assistant("a first answer"));
		disk.full = true;
		child.appendMessage(assistant("an answer the store refuses"));
		const { caller, refused } = await closeInToolCall(child);
		expect({ refused, holds: child.holdsTranscript() }).toEqual({ refused: true, holds: true });
		// Control: the timer armed in the same tool call keeps the caller until it is cleared.
		const keptByControl = !(await collected(caller, KEPT_READ_MS));
		clearControlTimer();
		const afterControl = await collected(caller, COLLECT_DEADLINE_MS);
		// Read after the collections: the transcript is still held, so its warning's timer is armed.
		expect(child.holdsTranscript()).toBe(true);
		child.releaseRetainedEntries();
		disk.full = false;
		expect({ keptByControl, released: afterControl }).toEqual({ keptByControl: true, released: true });
	}, 60_000);
});

describe("the wait for a session's admission after it refused a replayed held message", () => {
	let bus: IrcBus;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		bus = IrcBus.global() as IrcBus;
	});

	afterEach(() => {
		control.gate?.resolve();
		control.gate = undefined;
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("is armed outside the tool call whose replay the session refused while a /new ran", async () => {
		// If this regresses, a peer whose send replayed a held message into a session changing its conversation stays
		// in memory, with its agent, until the change ends: the bus's wait for that session keeps the peer's tool call.
		const admission = Promise.withResolvers<void>();
		const run = { refusedIn: [] as Array<string | undefined>, admissionAsked: false };
		const session = {
			...createSessionDefaults(),
			instanceId: "cooled-instance",
			isStreaming: false,
			runStartedAt: 0,
			sessionManager: { getSessionId: () => HELD_JOURNAL },
			hasQueuedIrcFrom: () => false,
			deliverIrcMessage: async (): Promise<IrcSessionDelivery> => {
				run.refusedIn.push(executingToolCallId());
				return { refused: transitionRefusalReason("a /new") };
			},
			waitForIrcAdmission: () => {
				run.admissionAsked = true;
				return admission.promise;
			},
		} as unknown as AgentSession;
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		registry.register({
			id: AGENT_ID,
			displayName: "cooled",
			kind: "sub",
			parentId: PARENT_ID,
			session,
			status: "idle",
		});
		const message: IrcMessage = {
			id: "held-for-admission",
			from: PEER_ID,
			to: AGENT_ID,
			body: QUESTION,
			ts: Date.now(),
		};
		bus.holdUndelivered(AGENT_ID, [message], {
			retryAtMs: Date.now() + COOLDOWN_MS,
			reason: "cooling",
			conversation: HELD_JOURNAL,
		});
		const caller = await replayInToolCall(() => run.admissionAsked);
		// Control: a reaction to a pending promise, armed in the same tool call, keeps the caller until it runs.
		const keptByControl = !(await collected(caller, KEPT_READ_MS));
		control.gate?.resolve();
		control.gate = undefined;
		const afterControl = await collected(caller, COLLECT_DEADLINE_MS);
		// Read after the collections: the session still changes its conversation, and the bus holds the message.
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);
		expect({ refusedIn: run.refusedIn, keptByControl, released: afterControl }).toEqual({
			refusedIn: [REPLAY_CALL_ID],
			keptByControl: true,
			released: true,
		});
	}, 60_000);

	/**
	 * Delivers what the bus holds for the cooled subagent inside a tool call of `caller`'s, until `armed` holds (the
	 * bus waits for the session's admission), and arms the control's promise reaction there; returns `caller`, weakly.
	 */
	async function replayInToolCall(armed: () => boolean): Promise<WeakRef<object>> {
		const caller = { name: "the tool call whose send replayed the held message" };
		await runInToolCall(caller, REPLAY_CALL_ID, async () => {
			bus.deliverHeld(AGENT_ID);
			expect(await waitFor(armed, 5_000)).toBe(true);
			armControlReaction();
		});
		return new WeakRef(caller);
	}
});

describe("the bus's warnings about a held message", () => {
	let bus: IrcBus;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		bus = IrcBus.global() as IrcBus;
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		// Parked, and adopted by no lifecycle: neither can be revived, so each delivery to them fails.
		for (const id of [PEER_ID, AGENT_ID]) {
			registry.register({ id, displayName: id, kind: "sub", parentId: PARENT_ID, session: null, status: "parked" });
		}
	});

	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	interface Logged {
		message: string;
		fields: Record<string, unknown>;
	}

	/**
	 * Runs `run` with a log sink on, which it reads as records arrive; returns each record's message and fields, the
	 * enclosing log context's included.
	 */
	async function logged(run: (records: readonly Logged[]) => Promise<void>): Promise<Logged[]> {
		const records: Logged[] = [];
		const off = logger.registerLogSink(event => {
			records.push({ message: event.message, fields: { ...event.context } });
		});
		try {
			await run(records);
		} finally {
			off();
		}
		return records;
	}

	/** The fields a held message's warning must name: the held conversation's session id, the recipient, the sender. */
	function named(fields: Record<string, unknown>): Record<string, unknown> {
		const { sessionId, to, from, id } = fields;
		return { sessionId, to, from, id };
	}

	it("name the conversation, recipient and sender when the stop's end comes and the replay's notice fails", async () => {
		// If this regresses, the warning that a sender was never told its message was dropped names no session and
		// no agent, and nothing the replay logs names the conversation: the bus's timer runs in no agent's log context.
		const lifecycle = AgentLifecycleManager.global();
		const ensureLiveTarget = lifecycle.ensureLiveTarget.bind(lifecycle);
		// What the replay logs on its way to the recipient, in the context it runs in.
		lifecycle.ensureLiveTarget = (id, coldRevive, options) => {
			if (id === AGENT_ID) logger.warn(REPLAY_PROBE);
			return ensureLiveTarget(id, coldRevive, options);
		};
		const records = await logged(async seen => {
			// Control: a record written inside a log context reaches the sink with that context's session id.
			logger.withContext({ sessionId: "control-session" }, () => logger.warn(CONTROL_RECORD));
			const message: IrcMessage = {
				id: "held-by-timer",
				from: PEER_ID,
				to: AGENT_ID,
				body: QUESTION,
				ts: Date.now(),
			};
			bus.holdUndelivered(AGENT_ID, [message], {
				retryAtMs: Date.now() + 50,
				reason: "cooling",
				conversation: HELD_JOURNAL,
			});
			expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);
			// The stop's end: the timer sends it again, the recipient cannot take it, and its sender not the notice.
			expect(await waitFor(() => !bus.hasPendingDeliveries(AGENT_ID), 5_000)).toBe(true);
			await waitFor(() => seen.some(record => record.message === NOTICE_NOT_DELIVERED), 5_000);
		});
		const sessionOf = (message: string) =>
			records.filter(record => record.message === message).map(r => r.fields.sessionId);
		const notices = records.filter(record => record.message === NOTICE_NOT_DELIVERED);
		expect({
			control: sessionOf(CONTROL_RECORD),
			replay: sessionOf(REPLAY_PROBE),
			notices: notices.map(record => named(record.fields)),
		}).toEqual({
			control: ["control-session"],
			replay: [HELD_JOURNAL],
			notices: [{ sessionId: HELD_JOURNAL, to: AGENT_ID, from: PEER_ID, id: "held-by-timer" }],
		});
	}, 30_000);

	it("name the conversation, recipient and sender when a send while it is held cannot reach its recipient", async () => {
		// If this regresses, the warning that a held recipient could not take a send names no session and no agent:
		// the send's context names its sender, or nothing.
		const records = await logged(async () => {
			const message: IrcMessage = { id: "held-first", from: PEER_ID, to: AGENT_ID, body: QUESTION, ts: Date.now() };
			bus.holdUndelivered(AGENT_ID, [message], {
				retryAtMs: Date.now() + COOLDOWN_MS,
				reason: "cooling",
				conversation: HELD_JOURNAL,
			});
			await bus.send({ from: PEER_ID, to: AGENT_ID, body: "a second question" });
			await waitFor(() => !bus.hasPendingDeliveries(AGENT_ID), 5_000);
		});
		const writes = records.filter(record => record.message === WRITE_NOT_TAKEN);
		expect(writes.length).toBeGreaterThan(0);
		expect(writes.map(record => ({ ...named(record.fields), id: typeof record.fields.id }))).toEqual(
			writes.map(() => ({ sessionId: HELD_JOURNAL, to: AGENT_ID, from: PEER_ID, id: "string" })),
		);
	}, 30_000);
});
