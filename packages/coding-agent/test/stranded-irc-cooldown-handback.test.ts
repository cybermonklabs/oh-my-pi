/**
 * A finished subagent whose wake turn its route stops: a peer's message wakes it while every route cools past
 * `retry.maxDelayMs`, and the turn ends on the route stop and sends nothing. The session hands the IRC messages that
 * turn recorded (its waking message) and those still queued (a peer's interrupt) back to the IRC bus with the stop,
 * so it owes them no turn (`ircWakesPending`) and the lifecycle can park it. The bus delivers them again once the
 * cooldown ends by its time, or once a run of the subagent finds a route, and a turn answers each, with the stopped
 * turn's other input (a parent's steer, a queued steer or follow-up) in its context. A stop that names no end has the
 * bus tell the sender at once. The hand-back records each queued message in the transcript first (so it outlasts the
 * process), and the model reads one copy of each message: the transcript keeps every record.
 *
 * The subagent's session is built as the task tool builds one, through the SDK, whose request context leaves out the
 * copies (`AgentSession.withoutReleasedSectionNotices`).
 *
 * Real timers, on purpose (the exception `ts-no-test-timers` names): what delivers a held message in production is
 * the bus's timer at the stop's end, on the platform clock, so the timed rows cool for {@link COOLDOWN_MS} and wait
 * for that timer to fire. Fake timers would also stop the timers each turn of the session runs on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type AgentSession, IRC_PINNED_STEP_CAP } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as ircBridge from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { FailuresAfterCommit } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SESSION_LEASE_EXPIRY_MS } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import type { IrcHoldOutcome } from "@oh-my-pi/pi-coding-agent/session/session-instance";
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import {
	clockAt,
	lastAssistant,
	lastRouteStopOf,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	type RowSession,
	reopen,
	reply,
	requestText,
	SOL_ROUTE,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "stranded-irc-cooldown-handback" });

const AGENT_ID = "CooledSub";
const PEER_ID = "Peer";
const PARENT_ID = "Main";
/** A live agent besides the peer. */
const OTHER_ID = "Other";
const FIRST = "FIRST-PEER-QUESTION";
const SECOND = "SECOND-QUESTION";
const THIRD = "THIRD-PEER-QUESTION";
const NOTE = "EXTENSION-ASIDE-NOTE";
/** The subagent's peer message that answers {@link FIRST}. */
const REPLY = "PEER-ANSWER-SENT";
/** A request error no retry and no fallback fixes, and no route stop: the provider refuses the request for good. */
const PERMANENT_ERROR: MockResponse = {
	stopReason: "error",
	errorMessage: "400 invalid_request_error: permanent fixture response",
};
/** Past `retry.maxDelayMs` (50 ms here), so a run that meets it stops; short, so a row waits for its end. */
const COOLDOWN_MS = 2_000;
/** A cooldown no row waits out: the bus's timer for it does not fire while the row runs. */
const LONG_COOLDOWN_MS = 60 * 60_000;
/** How long past a cooldown's end a row waits for the answers. */
const ANSWER_WAIT_MS = 8_000;
/** The fail-closed reserve policy with no fallback: a route in reserve serves no run, and none cools (`no_route`). */
const NO_ROUTE_SETTINGS = {
	"retry.usageAwareFallback": true,
	"retry.usageReservePolicy": "fail-closed",
	"retry.modelFallback": true,
	"retry.fallbackChains": {},
};

/**
 * `messages` as the model reads them in a process whose held-delivery epoch is `epoch` (`ircRecordsForModel`). Read
 * by name: the commit before the hand-back recorded queued messages, which this file also runs at, has no such export.
 */
function modelView(messages: AgentMessage[], epoch: string): AgentMessage[] | undefined {
	const forModel: typeof ircBridge.ircRecordsForModel | undefined = Reflect.get(ircBridge, "ircRecordsForModel");
	return forModel?.(messages, epoch);
}

/** This process's held-delivery epoch; undefined on a bus that has none (read by name, as {@link modelView}). */
function thisEpoch(bus: IrcBus): string | undefined {
	const epoch: unknown = Reflect.get(bus, "heldEpoch");
	return typeof epoch === "function" ? String(epoch.call(bus)) : undefined;
}

/** How many of `messages` carry `text`. */
const mentions = (messages: readonly unknown[], text: string): number =>
	messages.filter(message => JSON.stringify(message).includes(text)).length;

/** The input a request answers: its messages after the conversation's last answer. */
function newInput(request: RouteRequest): unknown[] {
	const messages = request.context.messages;
	return messages.slice(messages.findLastIndex(message => message.role === "assistant") + 1);
}

/** How many requests answer `text`: carry it in the input they answer. */
const answers = (requests: readonly RouteRequest[], text: string): number =>
	requests.filter(request => mentions(newInput(request), text) > 0).length;

/** A message to the subagent from `from` (the peer by default). */
const ircMessage = (id: string, body: string, from = PEER_ID): IrcMessage => ({
	id,
	from,
	to: AGENT_ID,
	body,
	ts: Date.now(),
});

/** An extension's aside that asks for no turn. */
const extensionNote = (live: AgentSession): Promise<unknown> =>
	live.sendCustomMessage(
		{ customType: "stranded-extension-note", content: NOTE, display: true, attribution: "agent" },
		{ deliverAs: "aside" },
	);

/** Polls until `done` holds or `ms` passed; returns whether it holds. */
async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(5);
	}
	return true;
}

/** Whether `message` is a hand-back's hold record: the transcript entry that names what the bus holds. */
const isHoldRecord = (message: AgentMessage): boolean => message.role === "custom" && message.customType === "irc:held";

/** A live peer that takes each IRC delivery and keeps it. */
function livePeer(): { session: AgentSession; received: IrcMessage[] } {
	const received: IrcMessage[] = [];
	const session = {
		isStreaming: true,
		runStartedAt: 0,
		deliverIrcMessage: async (message: IrcMessage) => {
			received.push(message);
			return "injected";
		},
		waitForIrcReplies: async () => {},
		hasQueuedIrcFrom: () => false,
		subscribeRunState: () => () => {},
	};
	return { session: session as unknown as AgentSession, received };
}

interface Stranded {
	live: AgentSession;
	requests: RouteRequest[];
	stops: RowSession["stops"];
	sessionManager: SessionManager;
	/** When the route's cooldown ends (epoch ms). */
	cooldownEnd: number;
}

describe("a finished subagent whose wake turn its route stops", () => {
	let bus: IrcBus;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		bus = IrcBus.global() as IrcBus;
	});

	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** A file-backed transcript holding the subagent's finished task run, as a task's subagent has on disk. */
	function finishedTaskJournal(): SessionManager {
		const dir = path.join(rows.dir, `journal-${Bun.randomUUIDv7()}`);
		fs.mkdirSync(dir, { recursive: true });
		const sessionManager = SessionManager.create(dir, dir);
		sessionManager.appendMessage({ role: "user", content: "Review the change and report.", timestamp: Date.now() });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Reviewed: no findings." }],
			api: rows.sol.api,
			provider: rows.sol.provider,
			model: rows.sol.id,
			stopReason: "stop",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		return sessionManager;
	}

	/**
	 * The subagent, idle and registered under its parent, its route cooling for `cooldownMs` (`untimed`: no route
	 * serving it and none cooling); the peer's message `first` wakes a turn, `during` runs at that turn's start, while
	 * it streams, and this returns once the turn ended on its route stop.
	 */
	async function strand(
		options: {
			cooldownMs?: number;
			untimed?: boolean;
			first?: IrcMessage | ((live: AgentSession) => IrcMessage);
			during?: (live: AgentSession) => unknown;
			/** Runs before the peer's message wakes the turn. */
			beforeWake?: (live: AgentSession) => void;
			/** Keep the transcript in a file, for a reader to open it again. */
			journal?: boolean;
		} = {},
	): Promise<Stranded> {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: null,
			status: "parked",
		});
		// As the task tool starts a subagent: through the SDK, which registers it under its parent.
		const { live, requests, stops, sessionManager } = await rows.start(
			{
				model: rows.sol,
				agentId: AGENT_ID,
				parentAgentId: PARENT_ID,
				taskDepth: 1,
				...(options.journal ? { sessionManager: finishedTaskJournal() } : {}),
			},
			options.untimed ? NO_ROUTE_SETTINGS : { "retry.maxDelayMs": 50 },
		);
		registry.setStatus(AGENT_ID, "idle");
		const cooldownEnd = Date.now() + (options.cooldownMs ?? COOLDOWN_MS);
		if (options.untimed) {
			vi.spyOn(rows.authStorage.health, "model").mockImplementation(async provider =>
				provider === "openai"
					? {
							state: "reserve",
							accounts: [{ credentialId: 1, credentialType: "oauth", selected: true, state: "reserve" }],
						}
					: { state: "healthy", accounts: [] },
			);
		} else {
			rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd, "error: 429 rate limited");
		}
		options.beforeWake?.(live);
		// The agent emits the wake turn's start to listeners while it streams.
		let during: Promise<unknown> | undefined;
		const unsubscribe = live.agent.subscribe(event => {
			if (event.type !== "agent_start" || during) return;
			during = Promise.resolve(options.during?.(live));
		});
		try {
			const first = typeof options.first === "function" ? options.first(live) : options.first;
			expect(await live.deliverIrcMessage(first ?? ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => lastRouteStopOf(live) !== undefined, 10_000)).toBe(true);
		} finally {
			unsubscribe();
		}
		await during;
		await live.waitForIdle();
		expect(lastRouteStopOf(live)?.code).toBe(options.untimed ? "no_route" : "model_cooldown");
		expect(requests).toEqual([]);
		return { live, requests, stops, sessionManager, cooldownEnd };
	}

	/** Whether the bus holds what the subagent handed back, once the stopped turn settled. */
	const handedBack = (): Promise<boolean> => waitFor(() => bus.hasPendingDeliveries(AGENT_ID), 2_000);

	/** Waits past `end` for an answer to each of `texts`; returns whether each has one. */
	const answered = (requests: readonly RouteRequest[], end: number, texts: readonly string[]): Promise<boolean> =>
		waitFor(
			() => Date.now() > end && texts.every(text => answers(requests, text) > 0),
			end - Date.now() + ANSWER_WAIT_MS,
		);

	/** Adopts the subagent with a short idle TTL; returns its status once it parked, or after two seconds. */
	async function parkedStatus(): Promise<string | undefined> {
		const registry = AgentRegistry.global();
		AgentLifecycleManager.global().adopt(AGENT_ID, {
			idleTtlMs: 15,
			revive: async () => {
				throw new Error("no revival expected while the route stops it");
			},
		});
		registry.setStatus(AGENT_ID, "running");
		registry.setStatus(AGENT_ID, "idle");
		await waitFor(() => registry.get(AGENT_ID)?.status === "parked", 2_000);
		return registry.get(AGENT_ID)?.status;
	}

	it("hands the turn's waking message back to the bus, which delivers it when the cooldown ends, for one answer", async () => {
		// If this regresses, the peer's message stays in the transcript as the stopped turn's input with nothing left
		// to deliver it: the subagent owes no turn, parks, and the peer never gets an answer.
		const { live, requests, cooldownEnd } = await strand();
		expect(await handedBack()).toBe(true);
		expect(live.ircWakesPending).toBe(false);

		expect(await answered(requests, cooldownEnd, [FIRST])).toBe(true);
		await live.waitForIdle();
		expect(requests).toHaveLength(1);
		expect(requests[0]!.at).toBeGreaterThanOrEqual(cooldownEnd);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
		// The stopped turn recorded the message and its delivery records it again; the model reads the delivery only.
		expect(mentions(newInput(requests[0]!), FIRST)).toBe(1);
		expect(mentions(live.agent.state.messages, FIRST)).toBe(2);
	});

	it("hands a peer's interrupt the turn left queued back after the waking message, and answers each once", async () => {
		const { live, requests, sessionManager, cooldownEnd } = await strand({
			journal: true,
			during: live => live.deliverIrcMessage(ircMessage("m2", SECOND)),
		});
		const delivered = vi.spyOn(live, "deliverIrcMessage");
		expect(await handedBack()).toBe(true);
		expect(live.ircWakesPending).toBe(false);
		// The hand-back records the interrupt without a turn, so the transcript keeps it if the process ends.
		expect(mentions(live.agent.state.messages, SECOND)).toBe(1);
		// The transcript as a revive reads it: in this process the model reads neither held message (the bus delivers
		// each again); in another, each once.
		const reread = (await reopen(sessionManager)).buildSessionContext().messages;
		const inThisProcess = modelView(reread, thisEpoch(bus) ?? "") ?? [];
		const inAnother = modelView(reread, "another process") ?? [];
		expect([mentions(inThisProcess, FIRST), mentions(inThisProcess, SECOND)]).toEqual([0, 0]);
		expect([mentions(inAnother, FIRST), mentions(inAnother, SECOND)]).toEqual([1, 1]);

		// The bus's timer at the cooldown's end delivers them, oldest first.
		expect(await answered(requests, cooldownEnd, [FIRST, SECOND])).toBe(true);
		await live.waitForIdle();
		expect(delivered.mock.calls.map(([message]) => message.id)).toEqual(["m1", "m2"]);
		expect(requests.every(request => request.at >= cooldownEnd)).toBe(true);
		expect([answers(requests, FIRST), answers(requests, SECOND)]).toEqual([1, 1]);
		expect(requests.every(request => mentions(newInput(request), SECOND) <= 1)).toBe(true);
		// The transcript keeps both records of each: the stopped turn's or the hand-back's, and the delivery's. A later
		// process reads the last of them only.
		expect([mentions(live.agent.state.messages, FIRST), mentions(live.agent.state.messages, SECOND)]).toEqual([2, 2]);
		const later = modelView(live.agent.state.messages, "another process") ?? [];
		expect([mentions(later, FIRST), mentions(later, SECOND)]).toEqual([1, 1]);
	});

	it("hands back each message as the object it was delivered as, so every field reaches the next delivery", async () => {
		// A field this branch's message type does not name (a sender's session instance, say) rides on the object only.
		const first = { ...ircMessage("m1", FIRST), probeField: "kept" } as IrcMessage;
		const second = { ...ircMessage("m2", SECOND), probeField: "kept" } as IrcMessage;
		const held = vi.spyOn(bus, "holdUndelivered");
		const { live, requests, cooldownEnd } = await strand({ first, during: live => live.deliverIrcMessage(second) });
		const delivered = vi.spyOn(live, "deliverIrcMessage");
		expect(await handedBack()).toBe(true);
		const handed = held.mock.calls.flatMap(([, messages]) => messages);
		// If this regresses, the queued interrupt goes back rebuilt from its record, without the fields it lacks.
		expect(handed.find(message => message.id === "m2")).toBe(second);
		expect(handed).toHaveLength(2);
		expect(handed[0]).toBe(first);
		expect(handed[1]).toBe(second);

		expect(await answered(requests, cooldownEnd, [FIRST, SECOND])).toBe(true);
		expect(delivered.mock.calls.map(([message]) => Reflect.get(message, "probeField"))).toEqual(["kept", "kept"]);
	});

	it("hands a delivered-again message back again when its turn meets a later cooldown, and answers it after that", async () => {
		const { live, requests, stops, cooldownEnd } = await strand({
			during: live => live.deliverIrcMessage(ircMessage("m2", SECOND)),
		});
		expect(await handedBack()).toBe(true);
		// Another rate limit on the route moves its cooldown's end past the one the bus waits for.
		const laterEnd = cooldownEnd + COOLDOWN_MS;
		rows.registry.suppressSelector(SOL_ROUTE, laterEnd, "error: 429 rate limited again");

		expect(await answered(requests, laterEnd, [FIRST, SECOND])).toBe(true);
		await live.waitForIdle();
		// The bus delivered them at the first end, where a turn stopped again and handed them back.
		expect(stops.filter(stop => stop?.code === "model_cooldown").length).toBeGreaterThanOrEqual(2);
		expect(requests.every(request => request.at >= laterEnd)).toBe(true);
		expect([answers(requests, FIRST), answers(requests, SECOND)]).toEqual([1, 1]);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
	});

	for (const [input, during] of [
		[
			"a parent's message, which reaches it as a steer",
			(live: AgentSession) => live.deliverIrcMessage(ircMessage("p2", SECOND, PARENT_ID)),
		],
		["a follow-up queued during it", (live: AgentSession) => live.followUp(SECOND)],
		["a steer queued during it", (live: AgentSession) => live.steer(SECOND)],
	] as const) {
		it(`answers ${input}, which the stopped turn recorded, in the turn its waking message gets`, async () => {
			// If this regresses, that input is the stopped turn's, in the transcript, and nothing starts another turn.
			const { live, requests, cooldownEnd } = await strand({ during });
			expect(await answered(requests, cooldownEnd, [SECOND])).toBe(true);
			await live.waitForIdle();
			expect([answers(requests, FIRST), answers(requests, SECOND)]).toEqual([1, 1]);
			expect(mentions(live.agent.state.messages, SECOND)).toBe(1);
			expect(live.ircWakesPending).toBe(false);
		});
	}

	it("records an extension's aside the turn left queued without a turn, so the subagent owes none and parks", async () => {
		// If this regresses, the aside stays queued behind the stop: the subagent owes a turn for good and never parks.
		const { live } = await strand({ cooldownMs: LONG_COOLDOWN_MS, during: extensionNote });
		expect(await waitFor(() => !live.ircWakesPending, 2_000)).toBe(true);
		// In the conversation once, for the turn that answers the peer to read.
		expect(mentions(live.agent.state.messages, NOTE)).toBe(1);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);
		expect(await parkedStatus()).toBe("parked");
	});

	it("tells the peer at once, and parks, when a stop that names no end leaves its messages and an aside", async () => {
		const sends = vi.spyOn(bus, "send");
		const { live } = await strand({
			untimed: true,
			during: live => Promise.all([live.deliverIrcMessage(ircMessage("m2", SECOND)), extensionNote(live)]),
		});
		const notices = () =>
			sends.mock.calls
				.map(([message]) => message)
				.filter(message => message.from === AGENT_ID && message.to === PEER_ID);
		expect(await waitFor(() => !live.ircWakesPending, 2_000)).toBe(true);
		expect(await waitFor(() => notices().length >= 2, 2_000)).toBe(true);
		// One notice for each message, an answer that asks for none.
		expect(notices().map(notice => [notice.replyTo, notice.wakeRelay])).toEqual([
			["m1", true],
			["m2", true],
		]);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
		expect(mentions(live.agent.state.messages, NOTE)).toBe(1);
		expect(await parkedStatus()).toBe("parked");
	});

	it("hands a peer's message that waited behind a wake hold back to the bus once the hold is released", async () => {
		const { live, requests, cooldownEnd } = await strand();
		const release = live.holdIrcWakes();
		expect(await live.deliverIrcMessage(ircMessage("m2", SECOND))).toBe("woken");
		// A driven run holds the wakes: the message waits here, and the subagent owes it a turn.
		expect(live.ircWakesPending).toBe(true);
		release();
		expect(await waitFor(() => !live.ircWakesPending, 2_000)).toBe(true);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);

		expect(await answered(requests, cooldownEnd, [SECOND])).toBe(true);
		await live.waitForIdle();
		expect(answers(requests, SECOND)).toBe(1);
		// The transcript keeps the hand-back's record and the delivery's.
		expect(mentions(live.agent.state.messages, SECOND)).toBe(2);
	});

	it("delivers what it handed back after a later message's turn finds the route, before the bus's timer", async () => {
		const { live, requests, cooldownEnd } = await strand({
			cooldownMs: LONG_COOLDOWN_MS,
			during: live => live.deliverIrcMessage(ircMessage("m2", SECOND)),
		});
		expect(await handedBack()).toBe(true);
		const delivered = vi.spyOn(live, "deliverIrcMessage");

		// The route's cooldown ends by the clock; the bus's own timer, on real time, has not fired.
		clockAt(cooldownEnd + 1);
		await live.deliverIrcMessage(ircMessage("m3", THIRD));
		// The held messages' turn: the second request, after the later message's.
		expect(await waitFor(() => !bus.hasPendingDeliveries(AGENT_ID) && requests.length >= 2, 10_000)).toBe(true);
		await live.waitForIdle();

		// The later message's turn found the route, and what the bus held followed it.
		expect(requestText(requests[0]).includes(THIRD)).toBe(true);
		expect(requestText(requests[0]).includes(FIRST)).toBe(false);
		expect(requestText(requests[0]).includes(SECOND)).toBe(false);
		expect(delivered.mock.calls.map(([message]) => message.id)).toEqual(["m3", "m1", "m2"]);
		expect([answers(requests, FIRST), answers(requests, SECOND), answers(requests, THIRD)]).toEqual([1, 1, 1]);
		expect(mentions(live.agent.state.messages, SECOND)).toBe(2);
		expect(mentions(live.agent.state.messages, THIRD)).toBe(1);
	});

	it("keeps a held message with its actual conversation when its journal moves", async () => {
		// If this regresses, a `/move` while the bus holds the message leaves it with no conversation to deliver to:
		// the identity the bus checks is the journal's path, which the move changed.
		const { live, requests, sessionManager, cooldownEnd } = await strand({ journal: true, cooldownMs: 3_000 });
		expect(await handedBack()).toBe(true);
		const originalFile = sessionManager.getSessionFile();
		const originalId = sessionManager.getSessionId();
		const moved = path.join(rows.dir, "moved-work");
		fs.mkdirSync(moved, { recursive: true });
		await live.moveSession(moved, moved);
		const pathAfter = sessionManager.getSessionFile();
		expect(pathAfter).toBeDefined();
		expect(pathAfter).not.toBe(originalFile);
		expect(sessionManager.getSessionId()).toBe(originalId);
		expect(AgentRegistry.global().get(AGENT_ID)?.sessionFile).toBe(pathAfter!);
		expect(Date.now()).toBeLessThan(cooldownEnd);
		expect(await waitFor(() => !bus.hasPendingDeliveries(AGENT_ID), 8_000)).toBe(true);
		// The held message's own turn runs first, in the moved conversation.
		await live.waitForIdle();
		await live.prompt(THIRD);
		await live.waitForIdle();
		expect(answers(requests, THIRD)).toBe(1);
		expect(
			answers(requests, FIRST),
			JSON.stringify({ originalFile, pathAfter, requests: requests.map(requestText) }),
		).toBe(1);
	});

	for (const transition of ["keep", "new"] as const) {
		it(`keeps held messages out of a different in-memory conversation (${transition})`, async () => {
			// If this regresses, `/new` under the same registration answers the old conversation's held message.
			const { live, requests, sessionManager, cooldownEnd } = await strand({ cooldownMs: 3_000 });
			expect(await handedBack()).toBe(true);
			const registry = AgentRegistry.global();
			const generation = registry.get(AGENT_ID)?.generation;
			const originalId = sessionManager.getSessionId();
			expect(registry.get(AGENT_ID)?.sessionFile).toBeNull();
			if (transition === "new") {
				expect(await live.newSession()).toBe(true);
				expect(sessionManager.getSessionId()).not.toBe(originalId);
				expect(registry.get(AGENT_ID)?.generation).toBe(generation);
				expect(registry.get(AGENT_ID)?.sessionFile).toBeNull();
			}
			expect(Date.now()).toBeLessThan(cooldownEnd);
			expect(await waitFor(() => !bus.hasPendingDeliveries(AGENT_ID), 8_000)).toBe(true);
			await live.waitForIdle();
			await live.prompt(THIRD);
			await live.waitForIdle();
			expect(answers(requests, THIRD)).toBe(1);
			expect(
				answers(requests, FIRST),
				JSON.stringify({ originalId, finalId: sessionManager.getSessionId(), requests: requests.map(requestText) }),
			).toBe(transition === "keep" ? 1 : 0);
		});
	}

	for (const creation of ["sdk", "raw"] as const) {
		it(`answers the queued peer message once (${creation})`, async () => {
			// If this regresses, a session built with the raw constructor reads a held message both in its transcript and
			// in its delivery: only the SDK applied the filter that hides the stopped turn's record.
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "Main", kind: "main", session: null, status: "parked" });
			registry.register({
				id: PEER_ID,
				displayName: "Peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: null,
				status: "parked",
			});
			const settings = { "retry.maxDelayMs": 50 };
			const slowResponse = () => ({ ...OK, delayMs: 100 });
			const { live, requests } =
				creation === "sdk"
					? await rows.start(
							{ model: rows.sol, agentId: AGENT_ID, parentAgentId: PARENT_ID, taskDepth: 1 },
							settings,
							slowResponse,
						)
					: rows.session({
							model: rows.sol,
							answer: slowResponse,
							extra: { agentId: AGENT_ID, agentKind: "sub" },
							settings,
						});
			if (creation === "raw")
				registry.register({ id: AGENT_ID, displayName: "Sub", kind: "sub", parentId: PARENT_ID, session: live });
			registry.setStatus(AGENT_ID, "idle");
			const end = Date.now() + LONG_COOLDOWN_MS;
			rows.registry.suppressSelector(SOL_ROUTE, end, "error: 429 rate limited");
			let queued: Promise<unknown> | undefined;
			const unsub = live.agent.subscribe(event => {
				if (event.type !== "agent_start" || queued) return;
				queued = live.deliverIrcMessage(ircMessage("queued-id", SECOND));
			});
			expect(await live.deliverIrcMessage(ircMessage("waking-id", FIRST))).toBe("woken");
			expect(await waitFor(() => lastRouteStopOf(live)?.code === "model_cooldown", 5_000)).toBe(true);
			await live.waitForIdle();
			unsub();
			expect(await queued).toBe("injected");
			expect(await handedBack()).toBe(true);
			const original = live.deliverIrcMessage.bind(live);
			vi.spyOn(live, "deliverIrcMessage").mockImplementation(async message => {
				if (message.id === "queued-id") {
					if (!(await waitFor(() => requests.length === 1, 5_000)))
						throw new Error("first replay did not reach the model");
				}
				return original(message);
			});
			clockAt(end + 1);
			bus.deliverHeld(AGENT_ID);
			expect(await waitFor(() => !bus.hasPendingDeliveries(AGENT_ID), 5_000)).toBe(true);
			await live.waitForIdle();
			expect(answers(requests, FIRST)).toBe(1);
			expect(
				answers(requests, SECOND),
				JSON.stringify(
					requests.map(request => ({
						first: mentions(newInput(request), FIRST),
						second: mentions(newInput(request), SECOND),
					})),
				),
			).toBe(1);
		});
	}

	it("keeps a fresh send the bus answered `held` in the transcript through the session's end", async () => {
		// If this regresses, the bus reports `held` for a message only its memory has: a process exit loses it.
		const { live, sessionManager } = await strand({
			journal: true,
			cooldownMs: LONG_COOLDOWN_MS,
			during: live => live.deliverIrcMessage(ircMessage("m2", SECOND)),
		});
		expect(await handedBack()).toBe(true);
		const receipt = await bus.send({ from: PEER_ID, to: AGENT_ID, body: THIRD });
		expect(receipt.outcome).toBe("held");
		// The process ends: an exit disposes the session, and the bus, which keeps memory only, goes with it.
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		await live.dispose();
		IrcBus.resetGlobalForTests();
		const text = fs.readFileSync(file, "utf8");
		const count = (needle: string) => text.split(needle).length - 1;
		expect(
			[FIRST, SECOND, THIRD].map(count).every(n => n > 0),
			JSON.stringify([FIRST, SECOND, THIRD].map(count)),
		).toBe(true);
	});

	it("answers the held messages once each after a move, with no notice to the sender", async () => {
		// If this regresses, a `/move` while the bus holds the messages drops them and tells the peer so.
		const sends = vi.spyOn(bus, "send");
		const { live, requests, cooldownEnd } = await strand({
			journal: true,
			cooldownMs: 3_000,
			during: live => live.deliverIrcMessage(ircMessage("m2", SECOND)),
		});
		expect(await handedBack()).toBe(true);
		const fileBefore = AgentRegistry.global().get(AGENT_ID)?.sessionFile ?? null;
		const target = path.join(rows.dir, `moved-${Bun.randomUUIDv7()}`);
		fs.mkdirSync(target, { recursive: true });
		await live.moveSession(target, target);
		const fileAfter = AgentRegistry.global().get(AGENT_ID)?.sessionFile ?? null;
		expect(fileAfter !== null && fileAfter !== fileBefore).toBe(true);
		expect(await answered(requests, cooldownEnd, [FIRST, SECOND])).toBe(true);
		await live.waitForIdle();
		const toPeer = sends.mock.calls
			.map(([message]) => message)
			.filter(message => message.from === AGENT_ID && message.to === PEER_ID)
			.map(message => message.body.slice(0, 200));
		expect([answers(requests, FIRST), answers(requests, SECOND)]).toEqual([1, 1]);
		expect(toPeer).toEqual([]);
	});

	/**
	 * The subagent whose Sol route fails its first request with `overloaded` (`failFirst`) or serves it, and whose
	 * fallback, Opus, cools for {@link COOLDOWN_MS}; Sol itself cools for a minute, from the start unless it fails
	 * first, else from that failed request on (a cooldown another session records meanwhile). The failure leaves one
	 * retry: with none, a policy whose only fallback cools past `retry.maxDelayMs` ends the turn on the failure, with
	 * no retry run. The policy retries Sol, and that retry run meets both cooldowns. The peer's message wakes a turn;
	 * this returns once the turn ended on its route stop.
	 */
	async function strandOnFallback(failFirst: boolean) {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: null,
			status: "parked",
		});
		const { live, requests } = await rows.start(
			{
				model: rows.sol,
				agentId: AGENT_ID,
				parentAgentId: PARENT_ID,
				taskDepth: 1,
				sessionManager: finishedTaskJournal(),
			},
			{
				"retry.maxDelayMs": 50,
				"retry.maxRetries": 1,
				"retry.modelFallback": true,
				"retry.fallbackChains": { [SOL_ROUTE]: [OPUS_ROUTE] },
			},
			(model, attempt) => {
				if (!failFirst || model.identity.class !== "openai" || attempt !== 1) return OK;
				rows.registry.suppressSelector(SOL_ROUTE, Date.now() + 60_000, "error: 503 Service Unavailable");
				return OVERLOADED;
			},
		);
		registry.setStatus(AGENT_ID, "idle");
		const opusEnd = Date.now() + COOLDOWN_MS;
		if (!failFirst) {
			rows.registry.suppressSelector(SOL_ROUTE, Date.now() + 60_000, "error: 503 Service Unavailable");
		}
		rows.registry.suppressSelector(OPUS_ROUTE, opusEnd, "error: 503 Service Unavailable");
		expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
		expect(await waitFor(() => lastRouteStopOf(live) !== undefined, 10_000)).toBe(true);
		await live.waitForIdle();
		expect(lastRouteStopOf(live)?.code).toBe("model_cooldown");
		return { live, requests, opusEnd };
	}

	for (const failFirst of [false, true]) {
		const turn = failFirst ? "a retry run after a failed request" : "a turn";
		it(`hands back the waking message when ${turn} stops on its route, answered after the cooldown`, async () => {
			// If this regresses, a retry run's stop hands back only that run's input: the waking message the failed run
			// took is in neither the transcript's answers nor the bus.
			const { live, requests, opusEnd } = await strandOnFallback(failFirst);
			expect(requests.map(request => request.route)).toEqual(failFirst ? [SOL_ROUTE] : []);
			expect(await handedBack()).toBe(true);
			const before = requests.length;
			const afterStop = () => requests.slice(before).filter(request => mentions(newInput(request), FIRST) > 0);
			expect(await waitFor(() => afterStop().length > 0, opusEnd - Date.now() + ANSWER_WAIT_MS)).toBe(true);
			await live.waitForIdle();
			expect(afterStop().map(request => request.at >= opusEnd)).toEqual([true]);
		});
	}

	it("keeps both instance fields when the bus replays a stopped message", async () => {
		// If this regresses, a replayed message loses the conversation it came from or was sent to.
		const first = { ...ircMessage("identity-test", FIRST), fromInstance: "peer-instance-a" };
		const { live, requests, cooldownEnd } = await strand({
			first: live => ({ ...first, toInstance: live.instanceId }),
		});
		const delivered = vi.spyOn(live, "deliverIrcMessage");
		expect(await handedBack()).toBe(true);
		expect(await answered(requests, cooldownEnd, [FIRST])).toBe(true);
		await live.waitForIdle();
		const all = live.agent.state.messages.filter(
			entry =>
				entry.role === "custom" &&
				entry.customType === "irc:incoming" &&
				(entry.details as { id?: string })?.id === first.id,
		);
		expect(all.length).toBe(2);
		expect(all.map(entry => Reflect.get(entry, "details").fromInstance)).toEqual([
			first.fromInstance,
			first.fromInstance,
		]);
		expect(delivered.mock.calls.map(([message]) => [message.fromInstance, message.toInstance])).toEqual([
			[first.fromInstance, live.instanceId],
		]);
		expect(answers(requests, FIRST)).toBe(1);
	});

	it("does not tell a replacement sender about the old conversation's undeliverable message", async () => {
		// If this regresses, the notice about a dropped message goes to whichever agent now holds the sender's name.
		// With irc-latest composed, the notice goes to the first live ancestor of a gone sender; that row runs there.
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "Main", kind: "main", session: null, status: "parked" });
		const received: IrcMessage[] = [];
		const receiver = (instanceId: string, inbox: IrcMessage[]) =>
			({
				instanceId,
				deliverIrcMessage: async (message: IrcMessage) => {
					if (message.toInstance !== undefined && message.toInstance !== instanceId) return "refused";
					inbox.push(message);
					return "injected";
				},
				emitIrcRelayObservation() {},
			}) as unknown as AgentSession;
		const original: IrcMessage[] = [];
		registry.register({
			id: PEER_ID,
			displayName: "OldPeer",
			kind: "sub",
			parentId: PARENT_ID,
			session: receiver("peer-instance-a", original),
			status: "idle",
		});
		registry.register({
			id: AGENT_ID,
			displayName: "Sub",
			kind: "sub",
			parentId: PARENT_ID,
			session: receiver("recipient-instance-a", []),
			status: "idle",
		});
		bus.holdUndelivered(
			AGENT_ID,
			[
				{
					...ircMessage("old-question", FIRST),
					fromInstance: "peer-instance-a",
					toInstance: "recipient-instance-a",
				},
			],
			{ retryAtMs: Date.now() + LONG_COOLDOWN_MS, reason: "test route stopped" },
		);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(true);
		registry.unregister(PEER_ID);
		registry.register({
			id: PEER_ID,
			displayName: "NewPeer",
			kind: "sub",
			parentId: PARENT_ID,
			session: receiver("peer-instance-b", received),
			status: "idle",
		});
		// A reply the recipient addresses to the old sender instance is refused, not handed to the replacement.
		const oldReply = await bus.send({
			from: AGENT_ID,
			to: PEER_ID,
			fromInstance: "recipient-instance-a",
			toInstance: "peer-instance-a",
			body: "explicit old reply",
		});
		expect(oldReply.outcome).toBe("failed");
		expect(received).toEqual([]);
		registry.setStatus(AGENT_ID, "aborted");
		expect(await waitFor(() => !bus.hasPendingDeliveries(), 5_000)).toBe(true);
		expect(received, JSON.stringify(received)).toEqual([]);
	});

	for (const transition of ["keep", "new"] as const) {
		it(`binds a hand-back still writing its transcript to the conversation that took it (${transition})`, async () => {
			// If this regresses, the conversation `/new` makes during the hand-back's transcript write gets the message.
			const handback = vi.spyOn(bus, "holdUndelivered");
			const resume = Promise.withResolvers<void>();
			let paused = false;
			const { live, sessionManager, requests, cooldownEnd } = await strand({
				journal: true,
				cooldownMs: LONG_COOLDOWN_MS,
				during: live => {
					const manager = live.sessionManager;
					const flush = manager.flush.bind(manager);
					// The hand-back's transcript write waits here once its hold record is in the conversation.
					vi.spyOn(manager, "flush").mockImplementation(async () => {
						if (!paused && manager.buildSessionContext().messages.some(isHoldRecord)) {
							paused = true;
							await resume.promise;
						}
						await flush();
					});
				},
			});
			try {
				expect(await waitFor(() => paused, 4_000)).toBe(true);
				expect(handback.mock.calls).toHaveLength(0);
				const originalId = sessionManager.getSessionId();
				if (transition === "new") {
					expect(await live.newSession()).toBe(true);
					expect(sessionManager.getSessionId()).not.toBe(originalId);
				}
			} finally {
				resume.resolve();
			}
			// No one signal settles it: the bus takes the hand-back, or the session tells the sender itself.
			await waitFor(() => handback.mock.calls.length > 0, 1_000);
			clockAt(cooldownEnd + 1);
			bus.deliverHeld(AGENT_ID);
			expect(await waitFor(() => !bus.hasPendingDeliveries(AGENT_ID), 5_000)).toBe(true);
			await live.waitForIdle();
			await live.prompt(THIRD);
			await live.waitForIdle();
			expect(answers(requests, THIRD)).toBe(1);
			expect(
				answers(requests, FIRST),
				JSON.stringify(
					requests.map(request => ({
						first: mentions(newInput(request), FIRST),
						third: mentions(newInput(request), THIRD),
					})),
				),
			).toBe(transition === "keep" ? 1 : 0);
		});
	}

	for (const inGap of [false, true]) {
		const when = inGap ? "before the bus holds the message" : "after the bus held the message";
		it(`tells the sender once, and the new conversation answers nothing, when /new comes ${when}`, async () => {
			// If this regresses, the new conversation answers the old one's message, and no one tells its sender.
			const sends = vi.spyOn(bus, "send");
			const notices = () =>
				sends.mock.calls
					.map(([message]) => message)
					.filter(message => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === "m1");
			// A slow store: the first transcript flush after the route stop waits for `gate`.
			const gate = Promise.withResolvers<void>();
			let gated = 0;
			const { live, requests, sessionManager, cooldownEnd } = await strand({
				during: live => {
					const flush = live.sessionManager.flush.bind(live.sessionManager);
					vi.spyOn(live.sessionManager, "flush").mockImplementation(async () => {
						if (gated === 0 && lastRouteStopOf(live) !== undefined) {
							gated++;
							await gate.promise;
						}
						return flush();
					});
				},
			});
			const asked = () => requests.filter(request => mentions(request.context.messages, FIRST) > 0).length;
			const originalId = sessionManager.getSessionId();
			let replaced: boolean | undefined;
			try {
				// The hand-back recorded its hold and waits on the flush; the bus holds nothing yet.
				expect(await waitFor(() => live.agent.state.messages.some(isHoldRecord), 2_000)).toBe(true);
				expect(gated).toBe(1);
				expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
				if (!inGap) {
					gate.resolve();
					expect(await handedBack()).toBe(true);
				}
				void live.newSession().then(done => {
					replaced = done;
				});
				expect(await waitFor(() => replaced !== undefined, 5_000)).toBe(true);
			} finally {
				gate.resolve();
			}
			expect(replaced).toBe(true);
			expect(sessionManager.getSessionId()).not.toBe(originalId);
			// Past the cooldown's end, when the bus's timer sends what it holds, a notice or a request shows.
			expect(
				await waitFor(
					() => Date.now() > cooldownEnd && (notices().length > 0 || asked() > 0),
					cooldownEnd - Date.now() + ANSWER_WAIT_MS,
				),
			).toBe(true);
			await live.waitForIdle();
			// Nothing signals that no second notice or delivery is coming: give one the time a turn takes.
			await Bun.sleep(500);
			const report = JSON.stringify({ asked: asked(), notices: notices().map(notice => notice.body.slice(0, 200)) });
			expect(asked(), report).toBe(0);
			expect(notices(), report).toHaveLength(1);
		});
	}

	for (const failWrite of [false, true]) {
		const write = failWrite ? "the write fails" : "the write succeeds";
		it(`hands a peer's interrupt back to the bus only once its transcript took it (${write})`, async () => {
			// If this regresses, the bus holds a message the transcript lacks, which a process exit then loses.
			let writeTried = false;
			const handback = vi.spyOn(bus, "holdUndelivered");
			const sends = vi.spyOn(bus, "send");
			const { sessionManager } = await strand({
				journal: true,
				cooldownMs: LONG_COOLDOWN_MS,
				during: async live => {
					const manager = live.sessionManager;
					const append = manager.appendCustomMessageEntry.bind(manager);
					vi.spyOn(manager, "appendCustomMessageEntry").mockImplementation((...args) => {
						if (args[0] === "irc:incoming" && JSON.stringify(args[3]).includes(SECOND)) {
							writeTried = true;
							if (failWrite) throw new Error("injected transcript write failure on the queued interrupt");
						}
						return append(...args);
					});
					expect(await live.deliverIrcMessage(ircMessage("m2", SECOND))).toBe("injected");
				},
			});
			expect(await waitFor(() => writeTried, 3_000)).toBe(true);
			// The bus took the interrupt to hold: a hand-back of it that does not mark it unsaved (read by name: the commit
			// before the hand-back could mark one has no such field).
			const took = () =>
				handback.mock.calls.some(
					([, messages, stop]) =>
						Reflect.get(stop, "unsaved") === undefined && messages.some(message => message.id === "m2"),
				);
			// The sender hears the bus could not keep it.
			const told = () =>
				sends.mock.calls.some(
					([message]) =>
						message.from === AGENT_ID &&
						message.to === PEER_ID &&
						message.replyTo === "m2" &&
						message.body.includes("could not keep the message"),
				);
			expect(await waitFor(() => took() || told(), 3_000)).toBe(true);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			expect(fs.readFileSync(file, "utf8").includes(SECOND)).toBe(!failWrite);
			expect(took()).toBe(!failWrite);
			expect(told()).toBe(failWrite);
			expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(!failWrite);
		});
	}

	for (const failWrite of [false, true]) {
		const write = failWrite ? "the write fails" : "the write succeeds";
		it(`answers a fresh send \`held\` only once the transcript took it (${write})`, async () => {
			// If this regresses, the sender reads `held` for a message the transcript lacks: a process exit loses it.
			const { sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			let attempted = false;
			const append = sessionManager.appendCustomMessageEntry.bind(sessionManager);
			vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementation((...args) => {
				if (args[0] === "irc:incoming" && JSON.stringify(args[3]).includes(THIRD)) {
					attempted = true;
					if (failWrite) throw new Error("injected transcript write failure on a fresh held send");
				}
				return append(...args);
			});
			const receipt = await bus.send({ from: PEER_ID, to: AGENT_ID, body: THIRD });
			expect(attempted).toBe(true);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			expect(fs.readFileSync(file, "utf8").includes(THIRD)).toBe(!failWrite);
			expect(receipt.outcome, JSON.stringify(receipt)).toBe(failWrite ? "failed" : "held");
		});
	}

	for (const failRequest of [false, true]) {
		const end = failRequest ? "a permanent request error" : "an answer";
		it(`parks after a wake turn that ends with no route stop, retries off (${end}), and tells the peer once`, async () => {
			// If this regresses, a wake turn that failed for good still owes its message a turn: it never parks.
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
			registry.register({
				id: PEER_ID,
				displayName: "peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: null,
				status: "parked",
			});
			const sends = vi.spyOn(bus, "send");
			const { live, requests, stops } = await rows.start(
				{
					model: rows.sol,
					agentId: AGENT_ID,
					parentAgentId: PARENT_ID,
					taskDepth: 1,
					sessionManager: finishedTaskJournal(),
				},
				{ "retry.enabled": false, "retry.maxRetries": 0, "retry.modelFallback": false },
				() => (failRequest ? PERMANENT_ERROR : OK),
			);
			registry.setStatus(AGENT_ID, "idle");
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => stops.length > 0, 5_000)).toBe(true);
			await live.waitForIdle();
			expect(requests).toHaveLength(1);
			expect(stops).toEqual([undefined]);
			expect(lastAssistant(live)?.stopReason).toBe(failRequest ? "error" : "stop");
			const pending = live.ircWakesPending;
			const parked = await parkedStatus();
			expect({ pending, parked }).toEqual({ pending: false, parked: "parked" });
			// The unanswered message is settled once, as a stop that names no end: its sender is told at once, and why.
			const notices = () =>
				sends.mock.calls
					.map(([message]) => message)
					.filter(message => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === "m1");
			expect(await waitFor(() => notices().length === (failRequest ? 1 : 0), 2_000)).toBe(true);
			expect(notices().map(notice => notice.body.includes("permanent fixture response"))).toEqual(
				failRequest ? [true] : [],
			);
		});
	}

	for (const fails of [false, true]) {
		const end = fails ? "a request error" : "an answer";
		it(`parks after a wake turn that ends with no route stop and no retry left (${end})`, async () => {
			// If this regresses, the failed wake turn's message stays owed: the subagent never parks.
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
			registry.register({
				id: PEER_ID,
				displayName: "peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: null,
				status: "parked",
			});
			const { live, requests } = await rows.start(
				{ model: rows.sol, agentId: AGENT_ID, parentAgentId: PARENT_ID, taskDepth: 1 },
				{ "retry.maxDelayMs": 50, "retry.maxRetries": 0, "retry.modelFallback": false },
				() => (fails ? PERMANENT_ERROR : OK),
			);
			registry.setStatus(AGENT_ID, "idle");
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => requests.length >= 1 && !live.isStreaming, 10_000)).toBe(true);
			await live.waitForIdle();
			// The turn settles what it owes once it ended.
			await waitFor(() => !live.ircWakesPending, 2_000);
			const afterRun = {
				requests: requests.length,
				stop: lastRouteStopOf(live)?.code ?? null,
				lastStopReason: lastAssistant(live)?.stopReason ?? null,
				ircWakesPending: live.ircWakesPending,
				held: bus.hasPendingDeliveries(AGENT_ID),
			};
			const status = await parkedStatus();
			const report = JSON.stringify({ afterRun, status, liveSession: Boolean(registry.get(AGENT_ID)?.session) });
			// The run ended as the row says: one request, and no route stop.
			expect(afterRun.requests, report).toBe(1);
			expect(afterRun.lastStopReason === "error", report).toBe(fails);
			expect(afterRun.stop, report).toBe(null);
			// The session owes no turn, so the idle timer parks it.
			expect(afterRun.ircWakesPending, report).toBe(false);
			expect(status, report).toBe("parked");
		});
	}

	it("delivers held sends again in send order when their transcript writes finish out of order", async () => {
		// If this regresses, a later send whose transcript write finished first is delivered ahead of an earlier one.
		const { live, requests, cooldownEnd } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const older = "OLDER-HELD-SEND";
		const newer = "NEWER-HELD-SEND";
		const finishOlderWrite = Promise.withResolvers<void>();
		let olderWriting = false;
		let newerWritten = false;
		const hold = live.holdIrcMessages.bind(live);
		vi.spyOn(live, "holdIrcMessages").mockImplementation(async (...args) => {
			const [messages] = args;
			if (messages.some(message => message.body === older)) {
				olderWriting = true;
				await finishOlderWrite.promise;
			}
			const kept = await hold(...args);
			if (messages.some(message => message.body === newer)) newerWritten = true;
			return kept;
		});
		const delivered = vi.spyOn(live, "deliverIrcMessage");
		const first = bus.send({ from: PEER_ID, to: AGENT_ID, body: older });
		let second: Promise<IrcDeliveryReceipt> | undefined;
		try {
			expect(await waitFor(() => olderWriting, 4_000)).toBe(true);
			second = bus.send({ from: PEER_ID, to: AGENT_ID, body: newer });
			// The newer send's write finishes first where the bus lets it run ahead; a bus that orders the writes never
			// starts it, so no signal comes then: the wait is bounded.
			await waitFor(() => newerWritten, 1_000);
		} finally {
			finishOlderWrite.resolve();
		}
		expect((await Promise.all([first, second])).map(receipt => receipt?.outcome)).toEqual(["held", "held"]);
		clockAt(cooldownEnd + 1);
		bus.deliverHeld(AGENT_ID);
		expect(await waitFor(() => !bus.hasPendingDeliveries(AGENT_ID), 5_000)).toBe(true);
		await live.waitForIdle();
		expect(requests.length).toBeGreaterThan(0);
		expect(delivered.mock.calls.map(([message]) => message.body)).toEqual([FIRST, older, newer]);
	});

	/**
	 * The subagent, idle, whose wake turn is a run of more than one request: the peer's message `m1` wakes it, the
	 * run's first request calls a tool (`replied`: a peer message to `firstTo`, the peer unless named; else a read),
	 * and the route cools for {@link COOLDOWN_MS} once that tool has run, so the run's next request meets the route
	 * stop. A later request answers the peer when its input holds {@link FIRST}, else answers `ok`. The peer is live
	 * and keeps what reaches it.
	 */
	async function strandMidRun(replied: boolean, firstTo: string = PEER_ID) {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		const peer = livePeer();
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: peer.session,
			status: "running",
		});
		fs.writeFileSync(path.join(rows.dir, "notes.txt"), "No findings.\n");
		const firstReply: MockResponse = {
			content: [{ type: "toolCall", name: "write", arguments: { path: `agent://${firstTo}`, content: REPLY } }],
		};
		const replyToPeer: MockResponse = {
			content: [{ type: "toolCall", name: "write", arguments: { path: `agent://${PEER_ID}`, content: REPLY } }],
		};
		const readNotes: MockResponse = {
			content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }],
		};
		const { live, requests } = await rows.start(
			{
				model: rows.sol,
				agentId: AGENT_ID,
				parentAgentId: PARENT_ID,
				taskDepth: 1,
				toolNames: ["read", "write"],
			},
			{ "retry.maxDelayMs": 50 },
			(_model, attempt, context) => {
				if (attempt === 1) return replied ? firstReply : readNotes;
				const input = context.messages.slice(
					context.messages.findLastIndex(message => message.role === "assistant") + 1,
				);
				return mentions(input, FIRST) > 0 ? replyToPeer : OK;
			},
		);
		registry.setStatus(AGENT_ID, "idle");
		const cooldownEnd = Date.now() + COOLDOWN_MS;
		const unsubscribe = live.agent.subscribe(event => {
			if (event.type === "tool_execution_end")
				rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd, "error: 429 rate limited");
		});
		try {
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => lastRouteStopOf(live) !== undefined, 10_000)).toBe(true);
		} finally {
			unsubscribe();
		}
		await live.waitForIdle();
		expect(lastRouteStopOf(live)?.code).toBe("model_cooldown");
		// The run's first request went out and took the message; its next one met the stop.
		expect(requests).toHaveLength(1);
		expect(answers(requests, FIRST)).toBe(1);
		const replies = () => peer.received.filter(message => message.from === AGENT_ID);
		return { live, requests, replies, cooldownEnd };
	}

	it("hands back the message a run took but had not answered when a later request met its route stop", async () => {
		// If this regresses, the stopped run's waking message is lost: no later turn answers the peer.
		const { live, requests, replies, cooldownEnd } = await strandMidRun(false);
		expect(replies()).toEqual([]);
		expect(await handedBack()).toBe(true);
		expect(
			await waitFor(
				() => Date.now() > cooldownEnd && replies().length > 0,
				cooldownEnd - Date.now() + ANSWER_WAIT_MS,
			),
		).toBe(true);
		await live.waitForIdle();
		// One answer after the cooldown: the bus delivered the message again, and that turn replied once.
		expect(answers(requests, FIRST)).toBe(2);
		expect(replies().map(reply => reply.body)).toEqual([REPLY]);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
	});

	it("hands back no message the run answered with a peer message before a later request met its route stop", async () => {
		// If this regresses, the peer gets two answers: the bus delivers the answered message again after the cooldown.
		const { live, requests, replies, cooldownEnd } = await strandMidRun(true);
		expect(await waitFor(() => replies().length > 0, 2_000)).toBe(true);
		expect(await waitFor(() => !live.ircWakesPending, 2_000)).toBe(true);
		// The bus's timer sends what it holds at the cooldown's end, ahead of a later message, and nothing signals that it
		// had nothing to send: wait past the end (the route serves again then), then send the peer's next message, whose
		// answer comes after anything the bus held.
		expect(await waitFor(() => Date.now() > cooldownEnd, COOLDOWN_MS + 1_000)).toBe(true);
		await bus.send({ from: PEER_ID, to: AGENT_ID, body: THIRD });
		expect(await waitFor(() => answers(requests, THIRD) > 0, ANSWER_WAIT_MS)).toBe(true);
		await live.waitForIdle();
		expect(answers(requests, FIRST)).toBe(1);
		expect(replies().map(reply => reply.body)).toEqual([REPLY]);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
	});

	for (const replied of [false, true]) {
		const run = replied ? "answered it with a peer message" : "did not answer it";
		it(`tells the peer a wake turn ended for good without an answer only when its run ${run}`, async () => {
			// If this regresses, a peer the run already answered also hears that the turn ended without an answer.
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
			const peer = livePeer();
			registry.register({
				id: PEER_ID,
				displayName: "peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: peer.session,
				status: "running",
			});
			fs.writeFileSync(path.join(rows.dir, "notes.txt"), "No findings.\n");
			const replyToPeer: MockResponse = {
				content: [{ type: "toolCall", name: "write", arguments: { path: `agent://${PEER_ID}`, content: REPLY } }],
			};
			const readNotes: MockResponse = {
				content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }],
			};
			const sends = vi.spyOn(bus, "send");
			// The run's first request takes the message and calls a tool; its next request fails for good, and no retry runs.
			const { live, requests } = await rows.start(
				{
					model: rows.sol,
					agentId: AGENT_ID,
					parentAgentId: PARENT_ID,
					taskDepth: 1,
					toolNames: ["read", "write"],
				},
				{ "retry.enabled": false, "retry.maxRetries": 0, "retry.modelFallback": false },
				(_model, attempt) => (attempt === 1 ? (replied ? replyToPeer : readNotes) : PERMANENT_ERROR),
			);
			registry.setStatus(AGENT_ID, "idle");
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
			await live.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(lastAssistant(live)?.stopReason).toBe("error");
			expect(lastRouteStopOf(live)?.code ?? null).toBe(null);
			const notices = () =>
				sends.mock.calls
					.map(([message]) => message)
					.filter(
						message =>
							message.from === AGENT_ID &&
							message.to === PEER_ID &&
							message.body.includes("permanent fixture response"),
					);
			// The notice goes out as the ended turn settles; when none is due, nothing signals that: the wait is bounded.
			await waitFor(() => notices().length > 0, 2_000);
			const report = JSON.stringify(peer.received.map(message => message.body.slice(0, 120)));
			expect(
				peer.received.some(message => message.from === AGENT_ID && message.body === REPLY),
				report,
			).toBe(replied);
			expect(notices().length, report).toBe(replied ? 0 : 1);
			expect(live.ircWakesPending).toBe(false);
		});
	}

	// The cases name who the run's first reply reaches and the message its `replyTo` names.
	for (const [replyTo, to] of [
		["m1", PEER_ID],
		["different-message-id", PEER_ID],
		["m1", OTHER_ID],
	] as const) {
		const answeredIt = replyTo === "m1" && to === PEER_ID;
		it(`hands back the message a reply naming ${replyTo} to ${to} did ${answeredIt ? "" : "not "}answer`, async () => {
			// If this regresses, a reply that names another message, or that reaches another agent, drops the run's
			// waking message: the peer that asked it gets no answer.
			const other = livePeer();
			AgentRegistry.global().register({
				id: OTHER_ID,
				displayName: "other",
				kind: "sub",
				parentId: PARENT_ID,
				session: other.session,
				status: "running",
			});
			const realSend = bus.send.bind(bus);
			let firstReply = true;
			// The run's first reply, which its model writes to `to`, names `replyTo`.
			const send = vi.spyOn(bus, "send").mockImplementation((message, signal) => {
				if (firstReply && message.from === AGENT_ID && message.body === REPLY) {
					firstReply = false;
					return realSend({ ...message, replyTo }, signal);
				}
				return realSend(message, signal);
			});
			try {
				const { live, requests, replies, cooldownEnd } = await strandMidRun(true, to);
				expect(firstReply).toBe(false);
				// The reply reached `to` alone: when that is the other agent, the peer that asked has no answer.
				const reply = [[REPLY, replyTo]];
				expect(replies().map(message => [message.body, message.replyTo])).toEqual(to === PEER_ID ? reply : []);
				expect(other.received.map(message => [message.body, message.replyTo])).toEqual(
					to === OTHER_ID ? reply : [],
				);
				const replay = vi.spyOn(live, "deliverIrcMessage");
				// Past the cooldown's end, the peer's next message: the bus sends what it held ahead of it.
				expect(await waitFor(() => Date.now() > cooldownEnd, COOLDOWN_MS + 1_000)).toBe(true);
				await bus.send({ from: PEER_ID, to: AGENT_ID, body: THIRD });
				expect(await waitFor(() => answers(requests, THIRD) > 0, ANSWER_WAIT_MS)).toBe(true);
				await live.waitForIdle();
				expect(replay.mock.calls.map(([message]) => message.body)).toEqual(answeredIt ? [THIRD] : [FIRST, THIRD]);
			} finally {
				send.mockRestore();
			}
		});
	}

	/**
	 * The subagent, idle, whose first request answers the peer's first message with a peer message; `after` answers
	 * each later request by its attempt number. With `sessionManager`, the subagent starts on its transcript.
	 */
	async function replyingRun(
		after: (attempt: number) => MockResponse,
		settings: Record<string, unknown>,
		sessionManager?: SessionManager,
	) {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		const peer = livePeer();
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: peer.session,
			status: "running",
		});
		fs.writeFileSync(path.join(rows.dir, "notes.txt"), "No findings.\n");
		const replyToPeer: MockResponse = {
			content: [{ type: "toolCall", name: "write", arguments: { path: `agent://${PEER_ID}`, content: REPLY } }],
		};
		const { live, requests } = await rows.start(
			{
				model: rows.sol,
				agentId: AGENT_ID,
				parentAgentId: PARENT_ID,
				taskDepth: 1,
				toolNames: ["read", "write"],
				...(sessionManager ? { sessionManager } : {}),
			},
			settings,
			(_model, attempt) => (attempt === 1 ? replyToPeer : after(attempt)),
		);
		registry.setStatus(AGENT_ID, "idle");
		return { live, requests, peer };
	}

	for (const arrives of ["before", "after"] as const) {
		it(`tells the peer about a follow-up that arrived ${arrives} the run's reply went out, when the turn then ends for good`, async () => {
			// If this regresses, the reply to the first message counts as the answer to a follow-up the model had not
			// read when it wrote it: the follow-up is dropped, and its sender hears nothing.
			const sends = vi.spyOn(bus, "send");
			const { live, requests, peer } = await replyingRun(() => PERMANENT_ERROR, {
				"retry.enabled": false,
				"retry.maxRetries": 0,
				"retry.modelFallback": false,
			});
			// The peer sends the follow-up while the model writes the reply: it carries the time of the request that
			// wrote it. It reaches the subagent as the reply's tool call starts (`before`), or once the reply went out
			// (`after`), as a delivery that lags its send does (a held message keeps its send time).
			let followUp: Promise<unknown> | undefined;
			const unsubscribe = live.agent.subscribe(event => {
				if (!followUp && event.type === (arrives === "before" ? "tool_execution_start" : "tool_execution_end")) {
					followUp = live.deliverIrcMessage({ ...ircMessage("m2", SECOND), ts: requests[0]!.at });
				}
			});
			try {
				expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
				expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
			} finally {
				unsubscribe();
			}
			await followUp;
			await live.waitForIdle();
			const notices = (id: string) =>
				sends.mock.calls.filter(
					([message]) => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === id,
				);
			// The notice goes out as the ended turn settles; when none is due, nothing signals that: the wait is bounded.
			await waitFor(() => notices("m2").length > 0, 2_000);
			const report = JSON.stringify(peer.received.map(message => message.body.slice(0, 120)));
			// The run's second request carried the follow-up, and failed for good.
			expect(requests, report).toHaveLength(2);
			expect(mentions(newInput(requests[1]!), SECOND), report).toBe(1);
			expect(lastAssistant(live)?.stopReason, report).toBe("error");
			expect(
				peer.received.some(message => message.from === AGENT_ID && message.body === REPLY),
				report,
			).toBe(true);
			expect([notices("m1").length, notices("m2").length], report).toEqual([0, 1]);
		});
	}

	for (const hidden of [false, true]) {
		const hook = hidden ? "kept the message out of" : "left the message in";
		it(`settles the peer's message by the request that wrote the reply, when a context hook ${hook} it`, async () => {
			// If this regresses, a reply written from a request that never held the peer's message counts as its answer:
			// the run's end drops the message, and the peer is never told.
			const sends = vi.spyOn(bus, "send");
			const { live, requests, peer } = await replyingRun(() => PERMANENT_ERROR, {
				"retry.enabled": false,
				"retry.maxRetries": 0,
				"retry.modelFallback": false,
			});
			// An extension's `context` hook, after every transform of the session: with `hidden`, it takes the message out
			// of each request. The transcript keeps the message's record either way.
			const transform = live.agent.transformContext;
			live.agent.transformContext = async (messages, signal) => {
				const context = transform ? await transform(messages, signal) : messages;
				return hidden ? context.filter(message => mentions([message], FIRST) === 0) : context;
			};
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
			await live.waitForIdle();
			// The first request wrote the reply, with no replyTo, and held the message unless `hidden`; the second request
			// failed for good.
			expect(requests).toHaveLength(2);
			expect(mentions(requests[0]!.context.messages, FIRST)).toBe(hidden ? 0 : 1);
			expect(lastAssistant(live)?.stopReason).toBe("error");
			expect(peer.received.some(message => message.body === REPLY && !message.replyTo)).toBe(true);
			expect(mentions(live.agent.state.messages, FIRST)).toBe(1);
			const notices = () =>
				sends.mock.calls.filter(
					([message]) => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === "m1",
				);
			// The notice goes out as the ended turn settles; when none is due, nothing signals that: the wait is bounded.
			await waitFor(() => notices().length > 0, 2_000);
			expect(notices()).toHaveLength(hidden ? 1 : 0);
		});
	}

	it("settles the peer's message by the request that wrote the reply, when that request carried a turn a rebuild left out", async () => {
		// If this regresses, the request that wrote the reply no longer settles the peer's message when it also carried a
		// failed turn the transcript's rebuild left out of the message list (`restoreLeftOutTurns` puts it back): the peer
		// hears that the turn ended without an answer, although the reply answered it.
		const LEFT_OUT = "LEFT-OUT-FAILED-TURN";
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "EARLIER-REQUEST", timestamp: Date.now() });
		sessionManager.appendMessage({
			...reply(rows.sol, LEFT_OUT, 100),
			stopReason: "error",
			errorMessage: "503 Service Unavailable: the server is overloaded",
		});
		sessionManager.appendMessage({ role: "user", content: "LATER-REQUEST", timestamp: Date.now() });
		sessionManager.appendMessage(reply(rows.sol, "LATER-ANSWER", 200));
		const sends = vi.spyOn(bus, "send");
		const { live, requests, peer } = await replyingRun(
			() => PERMANENT_ERROR,
			{ "retry.enabled": false, "retry.maxRetries": 0, "retry.modelFallback": false },
			sessionManager,
		);
		// The rebuild left the failed turn out of the message list; each request puts it back after the earlier request.
		expect(mentions(live.agent.state.messages, LEFT_OUT)).toBe(0);
		expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
		expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
		await live.waitForIdle();
		// The first request carried the failed turn and the message, and wrote the reply with no replyTo; the second
		// request failed for good.
		expect(requests).toHaveLength(2);
		expect(mentions(requests[0]!.context.messages, LEFT_OUT)).toBe(1);
		expect(mentions(requests[0]!.context.messages, FIRST)).toBe(1);
		expect(lastAssistant(live)?.stopReason).toBe("error");
		expect(peer.received.some(message => message.body === REPLY && !message.replyTo)).toBe(true);
		const notices = () =>
			sends.mock.calls.filter(
				([message]) => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === "m1",
			);
		// The notice goes out as the ended turn settles; when none is due, nothing signals that: the wait is bounded.
		await waitFor(() => notices().length > 0, 2_000);
		expect(notices()).toHaveLength(0);
	});

	for (const to of [PEER_ID, "PeerJournal"]) {
		const name = to === PEER_ID ? "its id" : "a live alias, the file name of the transcript it runs";
		it(`settles the peer's message by a reply that names the peer by ${name}`, async () => {
			// If this regresses, a reply the bus delivers to the peer through an alias of it does not count as the answer:
			// the peer gets the reply, and then hears that the turn ended without an answer.
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
			const peer = livePeer();
			const sessionFile = path.join(rows.dir, `peer-${Bun.randomUUIDv7()}.jsonl`);
			registry.register({
				id: PEER_ID,
				displayName: "peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: peer.session,
				status: "running",
				sessionFile,
			});
			// A pane runs the peer's transcript, so the transcript's file name reaches the peer too.
			expect(registry.bindLiveName("PeerJournal", PEER_ID, sessionFile)).toBe(true);
			expect(registry.get(to)?.id).toBe(PEER_ID);
			const sends = vi.spyOn(bus, "send");
			const replyToPeer: MockResponse = {
				content: [{ type: "toolCall", name: "write", arguments: { path: `agent://${to}`, content: REPLY } }],
			};
			const { live, requests } = await rows.start(
				{ model: rows.sol, agentId: AGENT_ID, parentAgentId: PARENT_ID, taskDepth: 1, toolNames: ["write"] },
				{ "retry.enabled": false, "retry.maxRetries": 0, "retry.modelFallback": false },
				(_model, attempt) => (attempt === 1 ? replyToPeer : PERMANENT_ERROR),
			);
			registry.setStatus(AGENT_ID, "idle");
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
			await live.waitForIdle();
			const notices = () =>
				sends.mock.calls.filter(
					([message]) => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === "m1",
				);
			// The notice goes out as the ended turn settles; when none is due, nothing signals that: the wait is bounded.
			await waitFor(() => notices().length > 0, 2_000);
			const report = JSON.stringify(peer.received.map(message => [message.body.slice(0, 120), message.to]));
			// The first request held the message and wrote the reply, with no replyTo; the second failed for good.
			expect(requests, report).toHaveLength(2);
			expect(mentions(requests[0]!.context.messages, FIRST), report).toBe(1);
			expect(lastAssistant(live)?.stopReason, report).toBe("error");
			expect(
				peer.received.filter(message => message.body === REPLY && !message.replyTo).map(message => message.to),
				report,
			).toEqual([PEER_ID]);
			expect(bus.answered(AGENT_ID, ircMessage("m1", FIRST)), report).toBe(true);
			expect(notices(), report).toHaveLength(0);
		});
	}

	it("tells the peer about a follow-up that reached the subagent while the provider streamed the reply", async () => {
		// If this regresses, a follow-up delivered after the request went out, but before the reply was final, counts as
		// answered by that reply: the run's end drops it, and its sender hears nothing.
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		const peer = livePeer();
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: peer.session,
			status: "running",
		});
		const sends = vi.spyOn(bus, "send");
		const order: string[] = [];
		// The session, once started: the reply's request delivers the follow-up to it.
		const subagent: { session?: AgentSession } = {};
		let followUp: Promise<unknown> | undefined;
		const replyToPeer: MockResponse = {
			delayMs: 400,
			content: [{ type: "toolCall", name: "write", arguments: { path: `agent://${PEER_ID}`, content: REPLY } }],
		};
		const started = await rows.start(
			{ model: rows.sol, agentId: AGENT_ID, parentAgentId: PARENT_ID, taskDepth: 1, toolNames: ["read", "write"] },
			{ "retry.enabled": false, "retry.maxRetries": 0, "retry.modelFallback": false },
			(_model, attempt) => {
				if (attempt !== 1) return PERMANENT_ERROR;
				// The request is built; the follow-up reaches the subagent while the provider streams the reply.
				if (subagent.session && !followUp) {
					order.push("m2-sent");
					followUp = subagent.session.deliverIrcMessage(ircMessage("m2", SECOND)).then(outcome => {
						order.push(`m2:${String(outcome)}`);
						return outcome;
					});
				}
				return replyToPeer;
			},
		);
		subagent.session = started.live;
		const { live, requests } = started;
		registry.setStatus(AGENT_ID, "idle");
		const unsubscribe = live.agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") order.push("reply-end");
			if (event.type === "tool_execution_start") order.push("tool-start");
		});
		try {
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
		} finally {
			unsubscribe();
		}
		await followUp;
		await live.waitForIdle();
		const notices = (id: string) =>
			sends.mock.calls.filter(
				([message]) => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === id,
			);
		// The notice goes out as the ended turn settles; when none is due, nothing signals that: the wait is bounded.
		await waitFor(() => notices("m2").length > 0, 2_000);
		const report = JSON.stringify({
			order,
			requests: requests.length,
			received: peer.received.map(message => [message.body.slice(0, 80), message.replyTo]),
		});
		// The follow-up reached the session before the reply was final, and the request that wrote the reply lacked it.
		expect(order.indexOf("m2-sent"), report).toBeGreaterThan(-1);
		expect(order.indexOf("m2-sent"), report).toBeLessThan(order.indexOf("reply-end"));
		expect(mentions(requests[0]!.context.messages, FIRST), report).toBe(1);
		expect(mentions(requests[0]!.context.messages, SECOND), report).toBe(0);
		expect(requests, report).toHaveLength(2);
		expect(mentions(newInput(requests[1]!), SECOND), report).toBe(1);
		expect(lastAssistant(live)?.stopReason, report).toBe("error");
		expect(
			peer.received.some(message => message.from === AGENT_ID && message.body === REPLY),
			report,
		).toBe(true);
		expect([notices("m1").length, notices("m2").length], report).toEqual([0, 1]);
	});

	/**
	 * A background eval cell that waits, and sends the peer its reply once the test opens its gate: the eval call's
	 * step held `m1`, the follow-up `m2` reaches the subagent while that step's reply streams, and `steps` later model
	 * steps of `callsPerStep` read calls each run before the cell writes. Returns the notices the run's end sent.
	 */
	async function evalCellAfterLaterCalls(steps: number, callsPerStep: number) {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		const peer = livePeer();
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: peer.session,
			status: "running",
		});
		fs.writeFileSync(path.join(rows.dir, "notes.txt"), "No findings.\n");
		const gate = path.join(rows.dir, `eval-gate-${Bun.randomUUIDv7()}.txt`);
		const cell = [
			"for (;;) {",
			`\ttry { await tool.read({ path: ${JSON.stringify(gate)} }); break; } catch {}`,
			"\tawait new Promise(resolve => setTimeout(resolve, 10));",
			"}",
			`await tool.write({ path: ${JSON.stringify(`agent://${PEER_ID}`)}, content: ${JSON.stringify(REPLY)} });`,
		].join("\n");
		const m1 = ircMessage("m1", FIRST);
		const m2 = ircMessage("m2", SECOND);
		const sends = vi.spyOn(bus, "send");
		// The session, once started: the eval call's request delivers the follow-up to it.
		const subagent: { session?: AgentSession } = {};
		let followUp: Promise<unknown> | undefined;
		const runCell: MockResponse = {
			delayMs: 400,
			content: [{ type: "toolCall", name: "eval", arguments: { language: "js", code: cell, timeout: 280 } }],
		};
		const readNotes: MockResponse = {
			content: Array.from({ length: callsPerStep }, () => ({
				type: "toolCall" as const,
				name: "read",
				arguments: { path: "notes.txt" },
			})),
		};
		// The last step's reply is final: open the gate, and fail the run for good once the cell's reply went out.
		const afterTheCellWrote = async (): Promise<MockResponse> => {
			fs.writeFileSync(gate, "open\n");
			await waitFor(() => peer.received.some(message => message.body === REPLY), 60_000);
			return PERMANENT_ERROR;
		};
		const started = await rows.start(
			{
				model: rows.sol,
				agentId: AGENT_ID,
				parentAgentId: PARENT_ID,
				taskDepth: 1,
				toolNames: ["eval", "read", "write"],
			},
			{
				"retry.enabled": false,
				"retry.maxRetries": 0,
				"retry.modelFallback": false,
				"eval.autoBackground.enabled": true,
				"eval.autoBackground.thresholdMs": 0,
			},
			(_model, attempt) => {
				if (attempt === 1) {
					if (subagent.session && !followUp) followUp = subagent.session.deliverIrcMessage(m2);
					return runCell;
				}
				if (attempt <= 1 + steps) return readNotes;
				// The mock awaits a handler's promise.
				if (attempt === 2 + steps) return afterTheCellWrote() as unknown as MockResponse;
				return PERMANENT_ERROR;
			},
		);
		subagent.session = started.live;
		const { live, requests } = started;
		registry.setStatus(AGENT_ID, "idle");
		expect(await live.deliverIrcMessage(m1)).toBe("woken");
		expect(await waitFor(() => requests.length >= 2 + steps && !live.isStreaming, 240_000)).toBe(true);
		await followUp;
		await live.waitForIdle();
		const notices = (id: string) =>
			sends.mock.calls.filter(
				([message]) => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === id,
			);
		// The notice goes out as the ended turn settles; when none is due, nothing signals that: the wait is bounded.
		await waitFor(() => notices("m2").length > 0, 2_000);
		const report = JSON.stringify({
			steps,
			callsPerStep,
			requests: requests.length,
			answered: { m1: bus.answered(AGENT_ID, m1), m2: bus.answered(AGENT_ID, m2) },
			received: peer.received.map(message => [message.body.slice(0, 80), message.replyTo]),
			last: lastAssistant(live)?.errorMessage,
		});
		// The eval call's request held `m1` and not the follow-up; the next step's request carried the follow-up, and
		// the request after the later steps carried every read call they made.
		expect(mentions(requests[0]!.context.messages, FIRST), report).toBe(1);
		expect(mentions(requests[0]!.context.messages, SECOND), report).toBe(0);
		expect(mentions(newInput(requests[1]!), SECOND), report).toBe(1);
		expect(
			requests[1 + steps]!.context.messages.filter(
				message => message.role === "toolResult" && message.toolName === "read",
			),
			report,
		).toHaveLength(steps * callsPerStep);
		expect(fs.existsSync(gate), report).toBe(true);
		expect(
			peer.received.filter(message => message.from === AGENT_ID && message.body === REPLY && !message.replyTo),
			report,
		).toHaveLength(1);
		return { notices, report };
	}

	it("settles by the step of the eval call a background cell runs under, when the cell writes while a later step runs", async () => {
		// If this regresses, a peer message from a background eval cell answers what the step running when it writes had
		// in context: a follow-up the cell's step never held counts as answered, and the run's end drops it with no notice.
		const { notices, report } = await evalCellAfterLaterCalls(1, 1);
		expect([notices("m1").length, notices("m2").length], report).toEqual([0, 1]);
	});

	for (const [steps, callsPerStep] of [
		[1, 255],
		[1, 256],
		[13, 20],
	] as const) {
		it(`settles by the eval call's step while its cell runs, after ${steps} later step(s) of ${callsPerStep} tool calls`, async () => {
			// If this regresses, the session drops the eval call's step record after 256 later tool calls while the cell
			// still runs, and the cell's reply answers by the latest step: the follow-up is dropped with no notice.
			const { notices, report } = await evalCellAfterLaterCalls(steps, callsPerStep);
			expect([notices("m1").length, notices("m2").length], report).toEqual([0, 1]);
		}, 300_000);
	}

	it("answers nothing for a call an eval cell bridges once the eval call's pin of its step is gone", async () => {
		// If this regresses, such a call answers by the latest step, or by the record under the eval call's id, either of
		// which can hold a message the cell's step never did: the write settles it, and the run's end drops it with no
		// notice.
		const { live, requests } = await replyingRun(() => OK, {
			"retry.enabled": false,
			"retry.maxRetries": 0,
			"retry.modelFallback": false,
		});
		expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
		expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
		await live.waitForIdle();
		const recorded = live.agent.state.messages
			.flatMap(message => (message.role === "assistant" ? message.content : []))
			.find(part => part.type === "toolCall")?.id;
		const pin = recorded === undefined ? undefined : live.holdIrcStepContext(recorded);
		const pinned = pin && live.ircMessagesAnsweredBy("js-write-a", PEER_ID, recorded, pin.step);
		pin?.release();
		const answers = {
			pinned,
			released: pin && live.ircMessagesAnsweredBy("js-write-a", PEER_ID, recorded, pin.step),
			unpinned: recorded && live.ircMessagesAnsweredBy("js-write-a", PEER_ID, recorded),
			byGoneCall: live.ircMessagesAnsweredBy(
				"js-write-b",
				PEER_ID,
				"eval-call-gone",
				live.holdIrcStepContext("eval-call-gone").step,
			),
			unbridged: live.ircMessagesAnsweredBy("js-write-c", PEER_ID),
		};
		const report = JSON.stringify({ recorded, answers, requests: requests.length });
		expect(recorded, report).toBeDefined();
		expect(answers, report).toEqual({
			pinned: ["m1"],
			released: [],
			unpinned: [],
			byGoneCall: [],
			unbridged: ["m1"],
		});
	});

	for (const reused of [false, true]) {
		it(`settles by the eval call's own step when a later step ${reused ? "reuses" : "does not reuse"} its call id`, async () => {
			// If this regresses, a later step the provider gives the eval call's id takes the eval's step record: the
			// cell's reply answers a follow-up only that later step held, and the follow-up is dropped with no notice.
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
			const peer = livePeer();
			registry.register({
				id: PEER_ID,
				displayName: "peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: peer.session,
				status: "running",
			});
			const evalCall = "provider-call-id";
			const laterCall = reused ? evalCall : "provider-other-call-id";
			const gate = path.join(rows.dir, `reused-call-gate-${Bun.randomUUIDv7()}`);
			const ready = `${gate}.ready`;
			const notes = path.join(rows.dir, "reused-call-notes.txt");
			fs.writeFileSync(notes, "Ready.");
			const first = ircMessage("first-question", FIRST);
			const followUp = ircMessage("follow-up", SECOND);
			const code = [
				`await tool.write({path: ${JSON.stringify(ready)}, content: "started"});`,
				`for (;;) { try { await tool.read({path: ${JSON.stringify(gate)}}); break; } catch {} const tick = Promise.withResolvers(); setTimeout(tick.resolve, 10); await tick.promise; }`,
				`await tool.write({path: ${JSON.stringify(`agent://${PEER_ID}`)}, content: ${JSON.stringify(REPLY)}});`,
			].join("\n");
			let laterRequestHeldFollowUp = false;
			const { live, requests } = await rows.start(
				{
					model: rows.sol,
					agentId: AGENT_ID,
					parentAgentId: PARENT_ID,
					taskDepth: 1,
					toolNames: ["eval", "read", "write"],
				},
				{
					"retry.enabled": false,
					"retry.maxRetries": 0,
					"retry.modelFallback": false,
					"eval.autoBackground.enabled": true,
					"eval.autoBackground.thresholdMs": 0,
				},
				(_model, attempt) => {
					if (attempt === 1) {
						return {
							content: [
								{
									type: "toolCall",
									name: "eval",
									id: evalCall,
									arguments: { language: "js", code, timeout: 60 },
								},
							],
						};
					}
					if (attempt === 2) return { content: ["The first turn ends while the cell waits."] };
					if (attempt === 3) {
						return { content: [{ type: "toolCall", name: "read", id: laterCall, arguments: { path: notes } }] };
					}
					if (attempt === 4) {
						// The mock awaits a handler's promise: open the gate once the later step ran, and end the run once
						// the cell's reply went out.
						return (async (): Promise<MockResponse> => {
							laterRequestHeldFollowUp = requests.some(
								request => mentions(request.context.messages, SECOND) > 0,
							);
							fs.writeFileSync(gate, "open");
							await waitFor(() => peer.received.some(message => message.body === REPLY), 10_000);
							return PERMANENT_ERROR;
						})() as unknown as MockResponse;
					}
					return { content: ["No more work."] };
				},
			);
			const sends = vi.spyOn(bus, "send");
			registry.setStatus(AGENT_ID, "idle");
			try {
				expect(await live.deliverIrcMessage(first)).toBe("woken");
				expect(
					await waitFor(() => requests.length === 2 && !live.isStreaming && fs.existsSync(ready), 15_000),
				).toBe(true);
				expect(mentions(requests[0]!.context.messages, FIRST)).toBe(1);
				expect(mentions(requests[0]!.context.messages, SECOND)).toBe(0);
				expect(await live.deliverIrcMessage(followUp)).toBe("woken");
				expect(await waitFor(() => requests.length >= 4 && !live.isStreaming, 15_000)).toBe(true);
				await live.waitForIdle();
				const sent = sends.mock.calls.find(([message]) => message.body === REPLY)?.[0];
				const laterResult = requests[3]?.context.messages.find(
					message => message.role === "toolResult" && message.toolName === "read",
				);
				const report = JSON.stringify({ reused, laterRequestHeldFollowUp, answers: sent?.answers, laterResult });
				expect(laterRequestHeldFollowUp, report).toBe(true);
				expect(
					peer.received.filter(message => message.body === REPLY),
					report,
				).toHaveLength(1);
				expect(laterResult, report).toHaveProperty("toolCallId", laterCall);
				expect(sent?.answers, report).toEqual([first.id]);
			} finally {
				fs.writeFileSync(gate, "open");
				sends.mockRestore();
			}
		}, 60_000);
	}

	it(`keeps at most ${IRC_PINNED_STEP_CAP} pinned eval steps with no job limit, the oldest pinned cell's reply answering nothing`, async () => {
		// If this regresses, cells that run on with `async.maxJobs: 0` (no job limit) pin step records without bound.
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		const peer = livePeer();
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: peer.session,
			status: "running",
		});
		const first = ircMessage("pinned-question", FIRST);
		const gate = path.join(rows.dir, `pin-cap-gate-${Bun.randomUUIDv7()}`);
		const waitForGate = `for (;;) { try { await tool.read({path: ${JSON.stringify(gate)}}); break; } catch {} const tick = Promise.withResolvers(); setTimeout(tick.resolve, 250); await tick.promise; }`;
		const replyAfterGate = (body: string) =>
			`${waitForGate}\nawait tool.write({path: ${JSON.stringify(`agent://${PEER_ID}`)}, content: ${JSON.stringify(body)}});`;
		const evalCall = (id: string, code: string) => ({
			type: "toolCall" as const,
			name: "eval",
			id,
			arguments: { language: "js", code, timeout: 0 },
		});
		const oldest = "REPLY FROM THE OLDEST PINNED CELL";
		const newest = "REPLY FROM THE NEWEST PINNED CELL";
		const later = Array.from({ length: IRC_PINNED_STEP_CAP }, (_, i) =>
			evalCall(`pin-cap-later-${i}`, i === IRC_PINNED_STEP_CAP - 1 ? replyAfterGate(newest) : waitForGate),
		);
		const { live, requests } = await rows.start(
			{
				model: rows.sol,
				agentId: AGENT_ID,
				parentAgentId: PARENT_ID,
				taskDepth: 1,
				toolNames: ["eval", "read", "write"],
			},
			{
				"async.enabled": true,
				"async.maxJobs": 0,
				"eval.autoBackground.enabled": true,
				"eval.autoBackground.thresholdMs": 0,
			},
			(_model, attempt) => {
				if (attempt === 1) return { content: [evalCall("pin-cap-oldest", replyAfterGate(oldest))] };
				if (attempt === 2) return { content: later };
				return { content: ["Every cell is started."] };
			},
		);
		const pins: { step: string }[] = [];
		const hold = live.holdIrcStepContext.bind(live);
		const pinning = vi.spyOn(live, "holdIrcStepContext").mockImplementation(id => {
			const pin = hold(id);
			pins.push(pin);
			return pin;
		});
		const sends = vi.spyOn(bus, "send");
		registry.setStatus(AGENT_ID, "idle");
		try {
			expect(await live.deliverIrcMessage(first)).toBe("woken");
			expect(await waitFor(() => pins.length === IRC_PINNED_STEP_CAP + 1 && !live.isStreaming, 60_000)).toBe(true);
			const answering = pins.map(pin => live.ircMessagesAnsweredBy(undefined, PEER_ID, "a-cell", pin.step));
			fs.writeFileSync(gate, "open");
			expect(
				await waitFor(
					() => [oldest, newest].every(body => peer.received.some(message => message.body === body)),
					60_000,
				),
			).toBe(true);
			const answersOf = (body: string) => sends.mock.calls.find(([message]) => message.body === body)?.[0].answers;
			const report = JSON.stringify({
				pins: pins.length,
				answering: answering.filter(answers => answers.includes(first.id)).length,
				oldest: answersOf(oldest),
				newest: answersOf(newest),
				requests: requests.length,
				running: live.asyncJobManager?.getRunningJobs({ ownerId: AGENT_ID }).length,
			});
			expect(answersOf(oldest), report).toEqual([]);
			expect(answersOf(newest), report).toEqual([first.id]);
			expect(answering[0], report).toEqual([]);
			expect(
				answering.slice(1).every(answers => answers.includes(first.id)),
				report,
			).toBe(true);
		} finally {
			fs.writeFileSync(gate, "open");
			pinning.mockRestore();
			sends.mockRestore();
			await live.waitForIdle();
		}
	}, 120_000);

	for (const transition of ["new", "clear"] as const) {
		it(`reads the latest step for a tool call no reply holds only within the conversation it ran in (${transition})`, async () => {
			// If this regresses, a tool call no reply holds answers messages from a conversation the session left.
			const { live, requests } = await replyingRun(() => OK, {
				"retry.enabled": false,
				"retry.maxRetries": 0,
				"retry.modelFallback": false,
			});
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
			await live.waitForIdle();
			const before = {
				unrecorded: live.ircMessagesAnsweredBy("js-write-unrecorded", PEER_ID),
				none: live.ircMessagesAnsweredBy(undefined, PEER_ID),
				other: live.ircMessagesAnsweredBy("js-write-unrecorded", OTHER_ID),
			};
			if (transition === "new") expect(await live.newSession()).toBe(true);
			else expect(await live.resetSessionContext()).toBeDefined();
			const after = {
				unrecorded: live.ircMessagesAnsweredBy("js-write-unrecorded", PEER_ID),
				none: live.ircMessagesAnsweredBy(undefined, PEER_ID),
			};
			const report = JSON.stringify({ before, after, requests: requests.length });
			expect(requests, report).toHaveLength(2);
			expect(before, report).toEqual({ unrecorded: ["m1"], none: ["m1"], other: [] });
			expect(after, report).toEqual({ unrecorded: [], none: [] });
		});
	}

	it("hands back a follow-up that arrived while the run's reply went out, when a later request meets a route stop", async () => {
		// If this regresses, the follow-up counts as answered by the reply to the first message: no turn answers it after
		// the cooldown, and its sender hears nothing.
		const readNotes: MockResponse = {
			content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }],
		};
		const sends = vi.spyOn(bus, "send");
		const { live, requests } = await replyingRun(attempt => (attempt === 2 ? readNotes : OK), {
			"retry.maxDelayMs": 50,
		});
		const cooldownEnd = Date.now() + COOLDOWN_MS;
		let followUp: Promise<unknown> | undefined;
		let toolEnds = 0;
		// The peer sends the follow-up while the model writes the reply (it carries the time of the request that wrote
		// it), and it arrives as the reply's tool call runs; the route stops after the second request's tool call.
		const unsubscribe = live.agent.subscribe(event => {
			if (event.type === "tool_execution_start" && !followUp)
				followUp = live.deliverIrcMessage({ ...ircMessage("m2", SECOND), ts: requests[0]!.at });
			if (event.type === "tool_execution_end" && ++toolEnds === 2)
				rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd, "error: 429 rate limited");
		});
		try {
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => lastRouteStopOf(live) !== undefined, 10_000)).toBe(true);
		} finally {
			unsubscribe();
		}
		await followUp;
		await live.waitForIdle();
		expect(lastRouteStopOf(live)?.code).toBe("model_cooldown");
		expect(requests).toHaveLength(2);
		expect(mentions(newInput(requests[1]!), SECOND)).toBe(1);
		const told = (id: string) =>
			sends.mock.calls.some(
				([message]) => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === id,
			);
		// After the cooldown, a request answers the follow-up, and none the first message, which the reply answered.
		expect(
			await waitFor(
				() => requests.some(request => request.at >= cooldownEnd && mentions(newInput(request), SECOND) > 0),
				cooldownEnd - Date.now() + ANSWER_WAIT_MS,
			),
		).toBe(true);
		await live.waitForIdle();
		expect(answers(requests, FIRST)).toBe(1);
		expect([told("m1"), told("m2")]).toEqual([false, false]);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
	});

	it("holds nothing, and tells the sender, when the stopped run's own record of the waking message failed to append", async () => {
		// If this regresses, the bus holds a message whose record the transcript lacks, which a process exit then loses.
		const handback = vi.spyOn(bus, "holdUndelivered");
		const sends = vi.spyOn(bus, "send");
		let tried = false;
		await strand({
			journal: true,
			cooldownMs: LONG_COOLDOWN_MS,
			// The run's own record of its waking message fails to append.
			beforeWake: live => {
				const manager = live.sessionManager;
				const append = manager.appendCustomMessageEntry.bind(manager);
				vi.spyOn(manager, "appendCustomMessageEntry").mockImplementation((...args) => {
					if (args[0] === "irc:incoming" && JSON.stringify(args[3]).includes(FIRST)) {
						tried = true;
						throw new Error("injected transcript write failure on the waking message's record");
					}
					return append(...args);
				});
			},
		});
		const took = () =>
			handback.mock.calls.some(
				([, messages, stop]) =>
					Reflect.get(stop, "unsaved") === undefined && messages.some(message => message.id === "m1"),
			);
		const told = () =>
			sends.mock.calls.some(
				([message]) =>
					message.from === AGENT_ID &&
					message.to === PEER_ID &&
					message.replyTo === "m1" &&
					message.body.includes("could not keep the message"),
			);
		expect(await waitFor(() => took() || told(), 3_000)).toBe(true);
		expect([tried, took(), told()]).toEqual([true, false, true]);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
	});

	it("marks a hand-back whose transcript append failed dropped, so no later process answers what its senders lost", async () => {
		// If this regresses, the hold record of a failed hand-back hides its messages only while this process runs: the
		// next process answers a message whose sender was told it was not kept.
		const sends = vi.spyOn(bus, "send");
		const { sessionManager } = await strand({
			journal: true,
			cooldownMs: LONG_COOLDOWN_MS,
			during: async live => {
				const manager = live.sessionManager;
				const append = manager.appendCustomMessageEntry.bind(manager);
				vi.spyOn(manager, "appendCustomMessageEntry").mockImplementation((...args) => {
					if (args[0] === "irc:incoming" && JSON.stringify(args[3]).includes(SECOND)) {
						throw new Error("injected transcript write failure on the queued interrupt");
					}
					return append(...args);
				});
				expect(await live.deliverIrcMessage(ircMessage("m2", SECOND))).toBe("injected");
			},
		});
		const told = (id: string) =>
			sends.mock.calls.some(
				([message]) =>
					message.from === AGENT_ID &&
					message.to === PEER_ID &&
					message.replyTo === id &&
					message.body.includes("could not keep the message"),
			);
		expect(await waitFor(() => told("m1") && told("m2"), 3_000)).toBe(true);
		// The transcript as another process reads it. Nothing signals that the session's last append for the hand-back
		// is on disk: read it again until the model would not read the waking message there, for a bounded time.
		const deadline = Date.now() + 2_000;
		let reread = (await reopen(sessionManager)).buildSessionContext().messages;
		while (mentions(modelView(reread, "another process") ?? [], FIRST) > 0 && Date.now() < deadline) {
			await Bun.sleep(25);
			reread = (await reopen(sessionManager)).buildSessionContext().messages;
		}
		const report = JSON.stringify(
			reread.filter(isHoldRecord).map(record => record.role === "custom" && record.details),
		);
		// The waking message's record is on disk: the run recorded it before the stop.
		expect(mentions(reread, FIRST), report).toBeGreaterThan(0);
		expect(mentions(modelView(reread, thisEpoch(bus) ?? "") ?? [], FIRST), report).toBe(0);
		expect(mentions(modelView(reread, "another process") ?? [], FIRST), report).toBe(0);
		expect(bus.hasPendingDeliveries(AGENT_ID)).toBe(false);
	});

	it("logs, and does not reject, when the bus throws as it takes a hand-back", async () => {
		// If this regresses, the throw is an unhandled rejection, which ends the process and every subagent in it.
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			const handback = vi.spyOn(bus, "holdUndelivered").mockImplementation(() => {
				throw new Error("injected bus failure taking a hand-back");
			});
			await strand({ cooldownMs: LONG_COOLDOWN_MS });
			expect(await waitFor(() => handback.mock.calls.length > 0, 3_000)).toBe(true);
			// A rejection is reported once the microtasks after it ran: give them a few macrotask turns.
			await Bun.sleep(50);
			expect(rejections.map(String)).toEqual([]);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});

	for (const transition of ["keep", "new"] as const) {
		it(`refuses a fresh send whose held write reaches the session after /new (${transition})`, async () => {
			// If this regresses, a send the bus checked against the old conversation lands in the new one's transcript, and
			// its sender reads `held`. A recipient in a worker thread has this window: the write crosses threads.
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const originalId = sessionManager.getSessionId();
			const writeStarted = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const hold = live.holdIrcMessages.bind(live);
			vi.spyOn(live, "holdIrcMessages").mockImplementation(async (...args) => {
				if (args[0].some(message => message.body === THIRD)) {
					writeStarted.resolve();
					await resume.promise;
				}
				return hold(...args);
			});
			const pending = bus.send({ from: PEER_ID, to: AGENT_ID, body: THIRD });
			try {
				await writeStarted.promise;
				if (transition === "new") {
					expect(await live.newSession()).toBe(true);
					expect(sessionManager.getSessionId()).not.toBe(originalId);
				}
			} finally {
				resume.resolve();
			}
			const receipt = await pending;
			await live.waitForIdle();
			const reread = (await reopen(sessionManager)).buildSessionContext().messages;
			const report = JSON.stringify({ receipt, conversation: sessionManager.getSessionId() === originalId });
			// The conversation the name runs now, read as the next process reads it: only the one the send was checked
			// against keeps it.
			expect(mentions(modelView(reread, "another process") ?? [], THIRD), report).toBe(
				transition === "keep" ? 1 : 0,
			);
			expect(receipt.outcome, report).toBe(transition === "keep" ? "held" : "failed");
			if (transition === "new") expect(receipt.error, report).toContain("started another conversation");
		});
	}

	it("refuses a fresh send whose held write reaches the session while /clear resets its conversation", async () => {
		// If this regresses, a send the bus checked against the conversation /clear is dropping goes into the transcript
		// as the reset runs, and its sender reads `held`. /clear keeps the session id, so only the transition shows it.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const originalId = sessionManager.getSessionId();
		const originalInstance = live.instanceId;
		const writeStarted = Promise.withResolvers<void>();
		const written = Promise.withResolvers<IrcHoldOutcome>();
		let write: (() => void) | undefined;
		const hold = live.holdIrcMessages.bind(live);
		vi.spyOn(live, "holdIrcMessages").mockImplementation((...args) => {
			if (!args[0].some(message => message.body === THIRD)) return hold(...args);
			write = () => void hold(...args).then(written.resolve, written.reject);
			writeStarted.resolve();
			return written.promise;
		});
		// The write reaches the session as the reset's transition to the cleared conversation starts.
		const unsubscribe = live.subscribeIrcWakeHolds(() => {
			if (live.instanceId === originalInstance) return;
			const reach = write;
			write = undefined;
			reach?.();
		});
		try {
			const pending = bus.send({ from: PEER_ID, to: AGENT_ID, body: THIRD });
			await writeStarted.promise;
			expect(await live.resetSessionContext()).toBeDefined();
			expect(write).toBeUndefined();
			const receipt = await pending;
			const report = JSON.stringify(receipt);
			expect(sessionManager.getSessionId(), report).toBe(originalId);
			expect(await written.promise, report).toEqual({ failed: expect.stringContaining("a /clear is in progress") });
			expect(receipt.outcome, report).toBe("failed");
			expect(receipt.error, report).toContain("a /clear is in progress");
		} finally {
			unsubscribe();
		}
	});

	it("refuses a fresh send whose held write reaches the session after /clear has reset its conversation", async () => {
		// If this regresses, a send the bus checked against the conversation /clear dropped goes into the cleared
		// conversation's transcript once the reset is done, and its sender reads `held`. /clear keeps the session id, and
		// no transition is pending any more: only the message's session instance shows it.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const originalId = sessionManager.getSessionId();
		const originalInstance = live.instanceId;
		const writeStarted = Promise.withResolvers<void>();
		const written = Promise.withResolvers<IrcHoldOutcome>();
		let write: (() => void) | undefined;
		const hold = live.holdIrcMessages.bind(live);
		vi.spyOn(live, "holdIrcMessages").mockImplementation((...args) => {
			if (!args[0].some(message => message.body === THIRD)) return hold(...args);
			write = () => void hold(...args).then(written.resolve, written.reject);
			writeStarted.resolve();
			return written.promise;
		});
		try {
			const pending = bus.send({ from: PEER_ID, to: AGENT_ID, body: THIRD });
			await writeStarted.promise;
			// The write reaches the session once the reset is done.
			expect(await live.resetSessionContext()).toBeDefined();
			expect(live.instanceId).not.toBe(originalInstance);
			const reach = write;
			if (!reach) throw new Error("The held write never reached the session");
			write = undefined;
			reach();
			const receipt = await pending;
			const reread = (await reopen(sessionManager)).buildSessionContext().messages;
			const persisted = mentions(modelView(reread, "next process") ?? [], THIRD);
			const report = JSON.stringify({ receipt, originalInstance, instance: live.instanceId, persisted });
			expect(sessionManager.getSessionId(), report).toBe(originalId);
			expect(persisted, report).toBe(0);
			expect(await written.promise, report).toBe("refused");
			expect(receipt.outcome, report).toBe("failed");
			expect(receipt.error, report).toContain("started another conversation");
		} finally {
			write?.();
		}
	});

	it("refuses a held write of a message sent by name that reaches the session while /clear resets its conversation", async () => {
		// If this regresses, a held message that names no session instance (a send addressed by name only) goes into the
		// transcript while the reset's transition is pending, and its sender reads `held`. The message's session instance
		// cannot show it: only the pending transition does.
		const NAMED = "HELD-BY-NAME-DURING-CLEAR";
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const originalInstance = live.instanceId;
		let written: Promise<IrcHoldOutcome> | undefined;
		// The write reaches the session as the reset's transition to the cleared conversation starts.
		const unsubscribe = live.subscribeIrcWakeHolds(() => {
			if (written || live.instanceId === originalInstance) return;
			written = live.holdIrcMessages([ircMessage("m9", NAMED)]);
		});
		try {
			expect(await live.resetSessionContext()).toBeDefined();
		} finally {
			unsubscribe();
		}
		if (!written) throw new Error("The held write never reached the session during the reset");
		const outcome = await written;
		const reread = (await reopen(sessionManager)).buildSessionContext().messages;
		const persisted = mentions(modelView(reread, "next process") ?? [], NAMED);
		const report = JSON.stringify({ outcome, originalInstance, instance: live.instanceId, persisted });
		expect(outcome, report).toEqual({ failed: expect.stringContaining("a /clear is in progress") });
		expect(persisted, report).toBe(0);
	});

	for (const replaced of [false, true]) {
		it(`keeps the question when the reply reached another conversation under the asker's name (replacement=${replaced})`, async () => {
			// If this regresses, a reply that reached only the asker's replacement counts as the answer to the question its
			// original conversation asked: the question is dropped, and that conversation never gets an answer.
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
			const oldPeer = livePeer();
			const newPeer = livePeer();
			Object.defineProperty(oldPeer.session, "instanceId", { value: "original-peer-instance" });
			Object.defineProperty(newPeer.session, "instanceId", { value: "replacement-peer-instance" });
			registry.register({
				id: PEER_ID,
				displayName: "peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: oldPeer.session,
				status: "running",
			});
			const firstResponse: MockResponse = {
				content: [{ type: "toolCall", name: "write", arguments: { path: `agent://${PEER_ID}`, content: REPLY } }],
			};
			let swapped = false;
			// The peer's name gets a replacement conversation as the run's first request answers.
			const { live, requests } = await rows.start(
				{ model: rows.sol, agentId: AGENT_ID, parentAgentId: PARENT_ID, taskDepth: 1, toolNames: ["write"] },
				{ "retry.maxDelayMs": 50 },
				(_model, attempt) => {
					if (attempt !== 1) return OK;
					if (replaced) {
						swapped = registry.attachSession(PEER_ID, newPeer.session, "/replacement.jsonl", oldPeer.session);
					}
					return firstResponse;
				},
			);
			registry.setStatus(AGENT_ID, "idle");
			const deliveries = vi.spyOn(live, "deliverIrcMessage");
			const cooldownEnd = Date.now() + COOLDOWN_MS;
			const unsubscribe = live.agent.subscribe(event => {
				if (event.type === "tool_execution_end") {
					rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd, "error: 429 rate limited");
				}
			});
			try {
				expect((await bus.send({ from: PEER_ID, to: AGENT_ID, body: FIRST })).outcome).toBe("woken");
				expect(await waitFor(() => lastRouteStopOf(live) !== undefined, 10_000)).toBe(true);
				await live.waitForIdle();
			} finally {
				unsubscribe();
			}
			expect(lastRouteStopOf(live)?.code).toBe("model_cooldown");
			expect(requests).toHaveLength(1);
			expect(answers(requests, FIRST)).toBe(1);
			expect(swapped).toBe(replaced);
			expect(deliveries.mock.calls[0]?.[0].fromInstance).toBe("original-peer-instance");
			const got = (peer: { received: IrcMessage[] }) =>
				peer.received.map(message => [message.body, message.toInstance]);
			expect(got(oldPeer)).toEqual(replaced ? [] : [[REPLY, "original-peer-instance"]]);
			expect(got(newPeer)).toEqual(replaced ? [[REPLY, "replacement-peer-instance"]] : []);
			// Past the cooldown's end, the peer's next message: the bus sends what it held ahead of it.
			expect(await waitFor(() => Date.now() > cooldownEnd, COOLDOWN_MS + 1_000)).toBe(true);
			await bus.send({ from: PEER_ID, to: AGENT_ID, body: THIRD });
			expect(await waitFor(() => answers(requests, THIRD) > 0, ANSWER_WAIT_MS)).toBe(true);
			await live.waitForIdle();
			expect(deliveries.mock.calls.map(([message]) => message.body)).toEqual(
				replaced ? [FIRST, FIRST, THIRD] : [FIRST, THIRD],
			);
		});
	}

	for (const replaced of [false, true]) {
		const next = replaced ? "a replacement conversation" : "the same conversation";
		it(`keeps the answer the asker got when the run's next write reaches ${next} under its name`, async () => {
			// If this regresses, a later write that reaches another conversation of the asker's name erases the record of
			// the answer the asker got: the question counts as unanswered, and the asker is told the turn ended without one.
			const NEXT_WRITE = "SECOND-DIRECT-WRITE";
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
			const oldPeer = livePeer();
			const newPeer = livePeer();
			Object.defineProperty(oldPeer.session, "instanceId", { value: "original-peer-instance" });
			Object.defineProperty(newPeer.session, "instanceId", { value: "replacement-peer-instance" });
			registry.register({
				id: PEER_ID,
				displayName: "peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: oldPeer.session,
				status: "running",
			});
			const write = (content: string): MockResponse => ({
				content: [{ type: "toolCall", name: "write", arguments: { path: `agent://${PEER_ID}`, content } }],
			});
			const sends = vi.spyOn(bus, "send");
			let asked: IrcMessage | undefined;
			let swapped = false;
			let firstAnswerRecorded = false;
			// The first request answers the question; the peer's name gets a replacement conversation as the second
			// request writes again, from a step that still held the question; the third fails for good.
			const { live, requests } = await rows.start(
				{ model: rows.sol, agentId: AGENT_ID, parentAgentId: PARENT_ID, taskDepth: 1, toolNames: ["write"] },
				{ "retry.enabled": false, "retry.maxRetries": 0, "retry.modelFallback": false },
				(_model, attempt) => {
					if (attempt === 1) return write(REPLY);
					if (attempt === 2) {
						firstAnswerRecorded = asked !== undefined && bus.answered(AGENT_ID, asked);
						if (replaced) {
							swapped = registry.attachSession(PEER_ID, newPeer.session, "/replacement.jsonl", oldPeer.session);
						}
						return write(NEXT_WRITE);
					}
					return PERMANENT_ERROR;
				},
			);
			registry.setStatus(AGENT_ID, "idle");
			const deliver = live.deliverIrcMessage.bind(live);
			live.deliverIrcMessage = message => {
				if (message.body === FIRST) asked ??= message;
				return deliver(message);
			};
			expect((await bus.send({ from: PEER_ID, to: AGENT_ID, body: FIRST })).outcome).toBe("woken");
			expect(await waitFor(() => requests.length >= 3 && !live.isStreaming, 10_000)).toBe(true);
			await live.waitForIdle();
			const question = asked;
			if (!question) throw new Error("The question never reached the subagent");
			const notices = () =>
				sends.mock.calls.filter(
					([message]) => message.from === AGENT_ID && message.to === PEER_ID && message.replyTo === question.id,
				);
			// The notice goes out as the ended turn settles; when none is due, nothing signals that: the wait is bounded.
			await waitFor(() => notices().length > 0, 2_000);
			const got = (peer: { received: IrcMessage[] }) =>
				peer.received.map(message => [message.body, message.toInstance]);
			const report = JSON.stringify({ old: got(oldPeer), new: got(newPeer), notices: notices().length });
			expect(requests, report).toHaveLength(3);
			expect(lastAssistant(live)?.stopReason, report).toBe("error");
			expect(swapped, report).toBe(replaced);
			expect(question.fromInstance, report).toBe("original-peer-instance");
			expect(firstAnswerRecorded, report).toBe(true);
			expect(got(oldPeer), report).toEqual(
				replaced
					? [[REPLY, "original-peer-instance"]]
					: [
							[REPLY, "original-peer-instance"],
							[NEXT_WRITE, "original-peer-instance"],
						],
			);
			expect(got(newPeer), report).toEqual(replaced ? [[NEXT_WRITE, "replacement-peer-instance"]] : []);
			expect(bus.answered(AGENT_ID, question), report).toBe(true);
			expect(notices(), report).toHaveLength(0);
		});
	}

	for (const during of [true, false]) {
		const when = during ? "before /clear wrote its reset boundary" : "after /clear wrote its reset boundary";
		it(`answers a held write of a message sent by name \`held\` only in the cleared conversation (${when})`, async () => {
			// If this regresses, /clear admits IRC messages again before it writes its reset boundary: a held write in that
			// window is answered `held` and lands ahead of the boundary, so the cleared conversation never reads it.
			const BODY = "HELD-AROUND-THE-CLEAR-BOUNDARY";
			const dir = path.join(rows.dir, `clear-boundary-${Bun.randomUUIDv7()}`);
			fs.mkdirSync(dir, { recursive: true });
			const sessionManager = SessionManager.create(dir, dir);
			sessionManager.appendMessage({ role: "user", content: "TRANSCRIPT-BEFORE-CLEAR", timestamp: Date.now() });
			const { live } = await rows.start({ model: rows.sol, agentId: AGENT_ID, sessionManager }, {}, () => OK);
			// A finished turn, so the journal is on disk.
			await live.prompt("Complete the seed turn.");
			await live.waitForIdle();
			expect(mentions((await reopen(sessionManager)).getEntries(), "Complete the seed turn.")).toBeGreaterThan(0);
			const originalInstance = live.instanceId;
			const boundary = vi.spyOn(sessionManager, "appendResetBoundary");
			const reached = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const reset = SessionMemory.prototype.resetContextForNewTranscript;
			// The reset waits after its memory step, the step before the one that writes the boundary.
			const memory = vi
				.spyOn(SessionMemory.prototype, "resetContextForNewTranscript")
				.mockImplementation(async function (this: SessionMemory) {
					await reset.call(this);
					reached.resolve();
					await gate.promise;
				});
			const message = ircMessage("m-clear", BODY);
			const resetting = live.resetSessionContext();
			let outcome: IrcHoldOutcome | undefined;
			try {
				await reached.promise;
				expect(live.instanceId).not.toBe(originalInstance);
				expect(boundary).not.toHaveBeenCalled();
				if (during) outcome = await live.holdIrcMessages([message]);
				gate.resolve();
				expect(await resetting).toBeDefined();
				expect(boundary).toHaveBeenCalledTimes(1);
				if (!during) outcome = await live.holdIrcMessages([message]);
			} finally {
				gate.resolve();
				await resetting;
				memory.mockRestore();
				boundary.mockRestore();
			}
			await sessionManager.flush();
			const journal = await reopen(sessionManager);
			const entries = journal.getEntries();
			const boundaryAt = entries.findLastIndex(entry => entry.type === "reset_boundary");
			const recordAt = entries.findIndex(entry => JSON.stringify(entry).includes(BODY));
			const persisted = mentions(modelView(journal.buildSessionContext().messages, "next process") ?? [], BODY);
			const report = JSON.stringify({ outcome, boundaryAt, recordAt, persisted });
			expect(boundaryAt, report).toBeGreaterThanOrEqual(0);
			if (!during) expect(recordAt, report).toBeGreaterThan(boundaryAt);
			expect({ outcome, persisted }, report).toEqual(
				during
					? { outcome: { failed: expect.stringContaining("a /clear is in progress") }, persisted: 0 }
					: { outcome: "held", persisted: 1 },
			);
		});
	}

	for (const clearQueued of [false, true]) {
		const when = clearQueued ? "when /clear starts before its records reach the journal" : "with no /clear";
		it(`keeps on the journal every held write it answered \`held\` (${when})`, async () => {
			// If this regresses, a /clear that starts after a held write was admitted, and before the write's records
			// reached the journal, makes the queued write skip them: the sender reads `held`, and the journal has nothing.
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const body = "IN-FLIGHT-HELD-WRITE-AT-CLEAR-ENTRY";
			const before = live.instanceId;
			const actualHold = live.holdIrcMessages.bind(live);
			let clearing: Promise<unknown> | undefined;
			let enteredHold = false;
			const hold = vi.spyOn(live, "holdIrcMessages").mockImplementation((messages, conversation) => {
				if (!messages.some(message => message.body === body)) return actualHold(messages, conversation);
				enteredHold = true;
				// Both calls start in this step: the /clear is queued before the write's records reach the journal.
				if (clearQueued) clearing = live.resetSessionContext();
				return actualHold(messages, conversation);
			});
			const receipt = await bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: before, body });
			hold.mockRestore();
			expect(enteredHold).toBe(true);
			if (clearQueued) {
				expect(await clearing).toBeDefined();
				expect(live.instanceId).not.toBe(before);
			}
			await sessionManager.flush();
			const reopened = (await reopen(sessionManager)).getEntries();
			const recordAt = reopened.findIndex(entry => JSON.stringify(entry).includes(body));
			const boundaryAt = reopened.findLastIndex(entry => entry.type === "reset_boundary");
			const report = JSON.stringify({ receipt, recordAt, boundaryAt });
			expect(receipt.outcome, report).toBe("held");
			expect(recordAt, report).toBeGreaterThanOrEqual(0);
			if (clearQueued) expect(boundaryAt, report).toBeGreaterThan(recordAt);
		});
	}

	/** What a /clear whose step after its commit failed reports, once: the commit, then the failure. */
	const CLEAR_FINISH_FAILED = "Cleared the context, but finishing the reset failed: ";

	/**
	 * A /clear whose step after its commit fails resolves, and reports that failure beside the commit with the text
	 * the step threw: the messages it reported.
	 */
	async function clearReporting(live: AgentSession): Promise<readonly string[]> {
		const failuresAfterCommit = new FailuresAfterCommit();
		await live.resetSessionContext({ failuresAfterCommit });
		return failuresAfterCommit.messages;
	}

	/** `messages` is the one report of a /clear that committed and could not finish, and it says `text`. */
	function expectClearReported(messages: readonly string[], text: string, report?: string): void {
		const facts = report ?? JSON.stringify(messages);
		expect(messages, facts).toHaveLength(1);
		expect(messages[0]?.startsWith(CLEAR_FINISH_FAILED), facts).toBe(true);
		expect(messages[0], facts).toContain(text);
	}

	for (const memoryFails of [false, true]) {
		const step = memoryFails ? "rejects" : "succeeds";
		it(`writes the reset boundary before /clear admits IRC messages again, when its memory step ${step}`, async () => {
			// If this regresses, a /clear whose memory step rejects admits messages again with no boundary on the journal:
			// the next write is answered `held`, and the journal still reads the conversation the /clear dropped.
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const old = live.instanceId;
			const seed = "Review the change and report.";
			expect(mentions((await reopen(sessionManager)).buildSessionContext().messages, seed)).toBe(1);
			const reset = vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript");
			if (memoryFails) reset.mockRejectedValueOnce(new Error("memory reset rejected"));
			try {
				const failuresAfterCommit = new FailuresAfterCommit();
				const cleared = await live.resetSessionContext({ failuresAfterCommit });
				// The memory step runs after the commit: its rejection is reported beside it, and /clear resolves.
				if (memoryFails) expectClearReported(failuresAfterCommit.messages, "memory reset rejected");
				else {
					expect(cleared).toBeDefined();
					expect(failuresAfterCommit.messages).toEqual([]);
				}
				expect(reset).toHaveBeenCalledTimes(1);
			} finally {
				reset.mockRestore();
			}
			expect(live.instanceId).not.toBe(old);
			const body = "NEW-INSTANCE-WRITE-AFTER-RESET";
			const receipt = await bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: live.instanceId, body });
			await sessionManager.flush();
			const journal = await reopen(sessionManager);
			const entries = journal.getEntries();
			const boundaryAt = entries.findLastIndex(entry => entry.type === "reset_boundary");
			const recordAt = entries.findIndex(entry => JSON.stringify(entry).includes(body));
			const visibleSeed = mentions(journal.buildSessionContext().messages, seed);
			const report = JSON.stringify({ receipt, boundaryAt, recordAt, visibleSeed });
			expect(receipt.outcome, report).toBe("held");
			expect(boundaryAt, report).toBeGreaterThanOrEqual(0);
			expect(recordAt, report).toBeGreaterThan(boundaryAt);
			expect(visibleSeed, report).toBe(0);
		});
	}

	for (const next of ["clear", "new"] as const) {
		const until = next === "clear" ? "a later /clear writes one" : "/new";
		it(`admits no IRC message while the journal lacks the reset boundary /clear failed to write, until ${until}`, async () => {
			// If this regresses, a /clear whose boundary append fails admits messages to the cleared conversation: a held
			// write lands on a journal that still reads the conversation the /clear dropped.
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const old = live.instanceId;
			const boundary = vi.spyOn(sessionManager, "appendResetBoundary").mockImplementationOnce(() => {
				throw new Error("boundary append failed");
			});
			expectClearReported(await clearReporting(live), "boundary append failed");
			const cleared = live.instanceId;
			const refused = {
				toOld: await live.holdIrcMessages([{ ...ircMessage("b-old", "B-OLD"), toInstance: old }]),
				toNew: await live.holdIrcMessages([{ ...ircMessage("b-new", "B-NEW"), toInstance: cleared }]),
				byName: await live.holdIrcMessages([ircMessage("b-name", "B-NAME")]),
				delivered: await live.deliverIrcMessage({ ...ircMessage("b-live", "B-LIVE"), toInstance: cleared }),
				sent: (await bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: cleared, body: "B-SENT" })).outcome,
			};
			const report = JSON.stringify({ old, cleared, refused, calls: boundary.mock.calls.length });
			boundary.mockRestore();
			expect(cleared, report).not.toBe(old);
			expect(refused, report).toEqual({
				toOld: { failed: expect.stringContaining("could not write its reset boundary") },
				toNew: { failed: expect.stringContaining("could not write its reset boundary") },
				byName: { failed: expect.stringContaining("could not write its reset boundary") },
				// The live delivery names the same reason the held writes name, so its sender reads it too.
				delivered: { refused: expect.stringContaining("could not write its reset boundary") },
				sent: "failed",
			});
			if (next === "clear") expect(await live.resetSessionContext()).toBeDefined();
			else expect(await live.newSession()).toBe(true);
			const afterInstance = live.instanceId;
			const after = await live.holdIrcMessages([{ ...ircMessage("b-after", "B-AFTER"), toInstance: afterInstance }]);
			expect(after, report).toBe("held");
		});
	}

	it("commits the cleared conversation, with its reset boundary, when /clear throws once it dropped the conversation", async () => {
		// If this regresses, an exception right after the drop rolls the session instance back while the conversation is
		// gone: messages addressed to the dropped conversation are admitted, and the journal gets no boundary.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const old = live.instanceId;
		const seed = "Review the change and report.";
		const drop = live.agent.reset.bind(live.agent);
		const reset = vi.spyOn(live.agent, "reset").mockImplementationOnce(() => {
			drop();
			throw new Error("thrown after the drop");
		});
		try {
			expectClearReported(await clearReporting(live), "thrown after the drop");
		} finally {
			reset.mockRestore();
		}
		const holds = {
			toOld: await live.holdIrcMessages([{ ...ircMessage("d-old", "D-OLD"), toInstance: old }]),
			toNew: await live.holdIrcMessages([{ ...ircMessage("d-new", "D-NEW"), toInstance: live.instanceId }]),
		};
		await sessionManager.flush();
		const journal = await reopen(sessionManager);
		const entries = journal.getEntries();
		const boundaryAt = entries.findLastIndex(entry => entry.type === "reset_boundary");
		const recordAt = entries.findIndex(entry => JSON.stringify(entry).includes("D-NEW"));
		const report = JSON.stringify({
			changed: live.instanceId !== old,
			holds,
			boundaryAt,
			recordAt,
			messages: live.agent.state.messages.length,
		});
		expect(live.instanceId, report).not.toBe(old);
		expect(holds, report).toEqual({ toOld: "refused", toNew: "held" });
		expect(boundaryAt, report).toBeGreaterThanOrEqual(0);
		expect(recordAt, report).toBeGreaterThan(boundaryAt);
		expect(mentions(journal.buildSessionContext().messages, seed), report).toBe(0);
	});

	for (const perInstance of [false, true]) {
		const answers = perInstance ? "one message, to 1,001 session instances" : "1,001 messages";
		it(`keeps at most 1,000 answer marks, the newest, after answers to ${answers}`, async () => {
			// If this regresses, the cap counts message ids: the marks of one message across the asker's session
			// instances grow without bound.
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
			const recipient = livePeer();
			let currentInstance = "single-peer-instance";
			let deliveries = 0;
			Object.defineProperty(recipient.session, "instanceId", { get: () => currentInstance });
			recipient.session.deliverIrcMessage = async message => {
				expect(message.toInstance).toBe(currentInstance);
				deliveries++;
				return "injected";
			};
			registry.register({
				id: PEER_ID,
				displayName: "peer",
				kind: "sub",
				parentId: PARENT_ID,
				session: recipient.session,
				status: "running",
			});
			const asked: IrcMessage[] = [];
			for (let i = 0; i < 1001; i++) {
				if (perInstance) currentInstance = `rotated-${i}`;
				const id = perInstance ? "original-question" : `question-${i}`;
				asked.push({ ...ircMessage(id, FIRST), fromInstance: currentInstance });
				const receipt = await bus.send({
					from: AGENT_ID,
					to: PEER_ID,
					toInstance: currentInstance,
					body: REPLY,
					replyTo: id,
				});
				expect(receipt.outcome).toBe("injected");
			}
			const answered = asked.map(question => bus.answered(AGENT_ID, question));
			const report = JSON.stringify({ perInstance, deliveries, marks: answered.filter(Boolean).length });
			expect(deliveries, report).toBe(1001);
			expect(answered.filter(Boolean), report).toHaveLength(1000);
			// The oldest mark went.
			expect(answered[0], report).toBe(false);
			expect(answered[1000], report).toBe(true);
		});
	}

	/**
	 * A held write whose transcript flush the store does not finish until `storage` resolves: every flush of the
	 * session manager waits for it while `hanging` holds.
	 */
	function stallFlushes(sessionManager: SessionManager) {
		const flushOf = sessionManager.flush.bind(sessionManager);
		const storage = Promise.withResolvers<void>();
		const stall = { hanging: true, hung: 0, release: () => storage.resolve() };
		const flush = vi.spyOn(sessionManager, "flush").mockImplementation(async () => {
			if (stall.hanging) {
				stall.hung++;
				await storage.promise;
			}
			return await flushOf();
		});
		return {
			stall,
			restore: () => {
				stall.hanging = false;
				storage.resolve();
				flush.mockRestore();
			},
		};
	}

	/** Settles with `work`'s value, or with "pending" after `ms`. */
	const within = <T>(work: Promise<T>, ms: number): Promise<T | "pending"> =>
		Promise.race([work, Bun.sleep(ms).then(() => "pending" as const)]);

	for (const transition of ["clear", "new"] as const) {
		it(
			`ends /${transition}'s wait at the store's write bound when the store does not finish a held write, changing nothing`,
			async () => {
				// If this regresses, a store that never finishes the flush of an admitted held write keeps the transition and
				// the write's sender waiting for good.
				const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
				expect(await handedBack()).toBe(true);
				const body = `HELD-WRITE-THE-STORE-DOES-NOT-FINISH-${transition}`;
				const before = { instance: live.instanceId, file: sessionManager.getSessionFile(), dropped: 0 };
				// The conversation as it was: the held write's own records join it before the store's flush.
				const kept = [...live.agent.state.messages];
				const { stall, restore } = stallFlushes(sessionManager);
				let settled: [IrcDeliveryReceipt, string] | "pending" = "pending";
				let after: typeof before | undefined;
				const started = Date.now();
				try {
					const receipt = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: before.instance, body });
					expect(await waitFor(() => stall.hung > 0, 4_000)).toBe(true);
					const ended = (transition === "clear" ? live.resetSessionContext() : live.newSession()).then(
						value => `resolved ${String(value)}`,
						(error: unknown) => String(error),
					);
					settled = await within(Promise.all([receipt, ended]), SESSION_LEASE_EXPIRY_MS + 15_000);
					after = {
						instance: live.instanceId,
						file: sessionManager.getSessionFile(),
						dropped: kept.filter((message, at) => live.agent.state.messages[at] !== message).length,
					};
				} finally {
					restore();
					await live.waitForIdle();
				}
				const report = JSON.stringify({
					transition,
					settled,
					ms: Date.now() - started,
					before,
					after,
					hung: stall.hung,
				});
				expect(settled, report).not.toBe("pending");
				const [receipt, ended] = settled as [IrcDeliveryReceipt, string];
				expect(ended, report).toContain(`/${transition} stopped`);
				expect(ended, report).toContain("did not persist");
				expect(ended, report).toContain("The conversation is unchanged");
				expect(receipt.outcome, report).toBe("failed");
				expect(receipt.error, report).toContain("Send it again");
				expect(after, report).toEqual(before);
				// The conversation it stayed in admits messages again.
				const later = await bus.send({
					from: PEER_ID,
					to: AGENT_ID,
					toInstance: before.instance,
					body: `${body}-LATER`,
				});
				expect(later.outcome, report).toBe("held");
			},
			SESSION_LEASE_EXPIRY_MS * 2 + 30_000,
		);
	}

	it("finishes /clear, and answers the held write `held` ahead of the boundary, once the stalled store finishes in time", async () => {
		// The control for the bound above: a store that finishes within it changes nothing in /clear.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const body = "HELD-WRITE-THE-STORE-FINISHES-LATE";
		const before = live.instanceId;
		const { stall, restore } = stallFlushes(sessionManager);
		let outcome: { receipt: string; clear: string } | undefined;
		try {
			const receipt = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: before, body });
			expect(await waitFor(() => stall.hung > 0, 4_000)).toBe(true);
			const clear = live.resetSessionContext().then(
				value => (value ? "finished" : "refused"),
				(error: unknown) => String(error),
			);
			// Let /clear reach its wait for the admitted write before the store finishes it.
			await Bun.sleep(1_000);
			restore();
			outcome = { receipt: (await receipt).outcome, clear: await clear };
		} finally {
			restore();
		}
		await sessionManager.flush();
		const entries = (await reopen(sessionManager)).getEntries();
		const recordAt = entries.findIndex(entry => JSON.stringify(entry).includes(body));
		const boundaryAt = entries.findLastIndex(entry => entry.type === "reset_boundary");
		const report = JSON.stringify({ outcome, recordAt, boundaryAt });
		expect(outcome, report).toEqual({ receipt: "held", clear: "finished" });
		expect(recordAt, report).toBeGreaterThanOrEqual(0);
		expect(boundaryAt, report).toBeGreaterThan(recordAt);
		expect(live.instanceId, report).not.toBe(before);
	});

	it("stops /clear at the user's cancel while it waits for a held write, with the conversation unchanged", async () => {
		// If this regresses, the user has no way out of a /clear that waits on a store that does not answer.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const body = "HELD-WRITE-WHILE-THE-USER-CANCELS";
		const before = live.instanceId;
		const kept = [...live.agent.state.messages];
		const { stall, restore } = stallFlushes(sessionManager);
		let cleared: string | "pending" = "pending";
		let waiting: { before: boolean; cancelled: boolean; after: boolean } | undefined;
		let receipt: Promise<IrcDeliveryReceipt> | undefined;
		try {
			receipt = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: before, body });
			expect(await waitFor(() => stall.hung > 0, 4_000)).toBe(true);
			const clear = live.resetSessionContext().then(
				value => `resolved ${String(value)}`,
				(error: unknown) => String(error),
			);
			const waitingBefore = await waitFor(() => live.isWaitingForStore, 4_000);
			const cancelled = live.cancelStoreWaits();
			cleared = await within(clear, 2_000);
			waiting = { before: waitingBefore, cancelled, after: live.isWaitingForStore };
		} finally {
			restore();
		}
		const sent = await receipt;
		const dropped = kept.filter((message, at) => live.agent.state.messages[at] !== message).length;
		const report = JSON.stringify({ cleared, waiting, receipt: sent, instance: live.instanceId, before, dropped });
		expect(waiting, report).toEqual({ before: true, cancelled: true, after: false });
		expect(cleared, report).toContain("/clear was cancelled");
		expect(cleared, report).toContain("The conversation is unchanged");
		expect(live.instanceId, report).toBe(before);
		expect(dropped, report).toBe(0);
		// The cancel ends the clear's wait, not the write: the store finished it, so the sender reads `held`.
		expect(sent?.outcome, report).toBe("held");
	});

	it("fails the sender, and /clear goes on, when an admitted held write's flush rejects", async () => {
		// A rejecting store is no stall: the bound above does not change it.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const body = "HELD-WRITE-WHOSE-FLUSH-REJECTS";
		const before = live.instanceId;
		const flushOf = sessionManager.flush.bind(sessionManager);
		let failNext = false;
		let failed = 0;
		const flush = vi.spyOn(sessionManager, "flush").mockImplementation(async () => {
			if (failNext) {
				failNext = false;
				failed++;
				throw new Error("flush rejected");
			}
			return await flushOf();
		});
		const holdOf = live.holdIrcMessages.bind(live);
		let clearing: Promise<unknown> | undefined;
		const hold = vi.spyOn(live, "holdIrcMessages").mockImplementation((messages, conversation) => {
			if (!messages.some(message => message.body === body)) return holdOf(messages, conversation);
			failNext = true;
			const held = holdOf(messages, conversation);
			clearing = live.resetSessionContext();
			return held;
		});
		let receipt: IrcDeliveryReceipt | undefined;
		let cleared: unknown;
		try {
			receipt = await bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: before, body });
			cleared = await within(clearing ?? Promise.resolve(undefined), 5_000);
		} finally {
			hold.mockRestore();
			flush.mockRestore();
		}
		await sessionManager.flush();
		const entries = (await reopen(sessionManager)).getEntries();
		const recordAt = entries.findIndex(entry => JSON.stringify(entry).includes(body));
		const boundaryAt = entries.findLastIndex(entry => entry.type === "reset_boundary");
		const report = JSON.stringify({
			receipt,
			failed,
			cleared: cleared === "pending" ? "pending" : cleared !== undefined,
			recordAt,
			boundaryAt,
		});
		expect(failed, report).toBe(1);
		expect(cleared, report).not.toBe("pending");
		expect(cleared, report).toBeDefined();
		expect(receipt?.outcome, report).toBe("failed");
		// A record the failed flush left is in the dropped conversation, never after the boundary.
		if (recordAt >= 0) expect(recordAt, report).toBeLessThan(boundaryAt);
	});

	it("reports that /clear could not finish, and admits no IRC message, when the store records that the reset boundary's write failed", async () => {
		// If this regresses, the session manager records the boundary's failed write without throwing: /clear reports
		// nothing, and a send is told `woken` into a conversation whose journal has no boundary.
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		const { live, sessionManager } = await rows.start({
			model: rows.sol,
			agentId: AGENT_ID,
			parentAgentId: PARENT_ID,
			taskDepth: 1,
			sessionManager: finishedTaskJournal(),
		});
		registry.setStatus(AGENT_ID, "idle");
		await sessionManager.flush();
		const journal = sessionManager.getSessionFile();
		expect(journal).toBeDefined();
		const aside = `${journal}.moved-aside`;
		expect(fs.readFileSync(journal!, "utf8")).toContain("Review the change and report.");
		// A directory where the journal was: the store's next write of it fails.
		fs.renameSync(journal!, aside);
		fs.mkdirSync(journal!);
		let outcome: { clear: string; receipt: string; boundary: boolean; latched: boolean } | undefined;
		try {
			const failuresAfterCommit = new FailuresAfterCommit();
			const clear = await live.resetSessionContext({ failuresAfterCommit }).then(
				() => failuresAfterCommit.messages.join("\n") || "resolved, and reported nothing",
				(error: unknown) => `rejected: ${String(error)}`,
			);
			const boundary = fs.readFileSync(aside, "utf8").includes('"type":"reset_boundary"');
			const latched = sessionManager.getPersistenceFailure() !== undefined;
			const receipt = await bus.send({
				from: PEER_ID,
				to: AGENT_ID,
				toInstance: live.instanceId,
				body: "SENT-AFTER-THE-BOUNDARY-WRITE-FAILED",
			});
			outcome = { clear, receipt: receipt.outcome, boundary, latched };
		} finally {
			fs.rmdirSync(journal!);
			fs.renameSync(aside, journal!);
			await live.waitForIdle();
		}
		const report = JSON.stringify(outcome);
		expect(outcome?.clear.startsWith(CLEAR_FINISH_FAILED), report).toBe(true);
		expect(outcome?.clear, report).toContain("could not write its reset boundary");
		expect(outcome, report).toMatchObject({ receipt: "failed", boundary: false, latched: true });
	});

	for (const exit of ["none", "memory", "after-drop"] as const) {
		it(`reads no step of the dropped conversation after a /clear that ends by: ${exit}`, async () => {
			// If this regresses, an exception right after the drop skips the generation bump: a tool call no reply holds
			// still answers a message only the dropped conversation saw.
			const { live, requests } = await replyingRun(() => OK, {
				"retry.enabled": false,
				"retry.maxRetries": 0,
				"retry.modelFallback": false,
			});
			expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
			expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
			await live.waitForIdle();
			const before = {
				unrecorded: live.ircMessagesAnsweredBy("js-write-unrecorded", PEER_ID),
				none: live.ircMessagesAnsweredBy(undefined, PEER_ID),
			};
			const memory = vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript");
			if (exit === "memory") memory.mockRejectedValueOnce(new Error("memory reset rejected"));
			const drop = live.agent.reset.bind(live.agent);
			const reset = vi.spyOn(live.agent, "reset");
			if (exit === "after-drop") {
				reset.mockImplementationOnce(() => {
					drop();
					throw new Error("thrown after the drop");
				});
			}
			let error: unknown;
			const failuresAfterCommit = new FailuresAfterCommit();
			try {
				await live.resetSessionContext({ failuresAfterCommit });
			} catch (caught) {
				error = caught;
			} finally {
				memory.mockRestore();
				reset.mockRestore();
			}
			const after = {
				unrecorded: live.ircMessagesAnsweredBy("js-write-unrecorded", PEER_ID),
				none: live.ircMessagesAnsweredBy(undefined, PEER_ID),
			};
			const report = JSON.stringify({
				exit,
				error: error === undefined ? null : String(error),
				reported: failuresAfterCommit.messages,
				before,
				after,
			});
			expect(before, report).toEqual({ unrecorded: ["m1"], none: ["m1"] });
			// Both exits are steps after the commit: /clear resolves and reports them.
			expect(error === undefined ? null : String(error), report).toBeNull();
			if (exit !== "none")
				expectClearReported(
					failuresAfterCommit.messages,
					exit === "memory" ? "memory reset" : "after the drop",
					report,
				);
			else expect(failuresAfterCommit.messages, report).toEqual([]);
			expect(live.agent.state.messages, report).toHaveLength(0);
			expect(after, report).toEqual({ unrecorded: [], none: [] });
		});
	}

	it("drops a peer message queued for the dropped conversation, and starts a new provider session, when /clear throws after the drop", async () => {
		// If this regresses, an exception right after the drop skips the steps that part the two conversations: a peer
		// message queued for the dropped conversation reaches the cleared one, and the provider session that holds the
		// dropped context goes on.
		const { live, requests } = await replyingRun(() => OK, {
			"retry.enabled": false,
			"retry.maxRetries": 0,
			"retry.modelFallback": false,
		});
		expect(await live.deliverIrcMessage(ircMessage("m1", FIRST))).toBe("woken");
		expect(await waitFor(() => requests.length >= 2 && !live.isStreaming, 10_000)).toBe(true);
		await live.waitForIdle();
		const queued = "QUEUED-FOR-THE-DROPPED-CONVERSATION";
		const providerSession = live.agent.sessionId;
		const requestsBefore = requests.length;
		const release = live.holdIrcWakes();
		let delivered: unknown;
		let error: unknown;
		const failuresAfterCommit = new FailuresAfterCommit();
		try {
			delivered = await live.deliverIrcMessage(ircMessage("queued-old", queued));
			const drop = live.agent.reset.bind(live.agent);
			const reset = vi.spyOn(live.agent, "reset").mockImplementationOnce(() => {
				drop();
				throw new Error("thrown after the drop");
			});
			try {
				await live.resetSessionContext({ failuresAfterCommit });
			} catch (caught) {
				error = caught;
			} finally {
				reset.mockRestore();
			}
		} finally {
			release();
		}
		// A queued message the clear kept would start a turn now that the wake hold is released.
		await Bun.sleep(500);
		await live.waitForIdle();
		const report = JSON.stringify({
			delivered,
			error: String(error),
			reported: failuresAfterCommit.messages,
			providerChanged: live.agent.sessionId !== providerSession,
			requests: requests.length - requestsBefore,
			inState: mentions(live.agent.state.messages, queued),
			inRequests: requests.slice(requestsBefore).filter(request => mentions(request.context.messages, queued) > 0)
				.length,
		});
		// The throw is a step after the commit: /clear resolves and reports it.
		expect(error, report).toBeUndefined();
		expectClearReported(failuresAfterCommit.messages, "thrown after the drop", report);
		expect(mentions(live.agent.state.messages, queued), report).toBe(0);
		expect(
			requests.slice(requestsBefore).some(request => mentions(request.context.messages, queued) > 0),
			report,
		).toBe(false);
		expect(live.agent.sessionId, report).not.toBe(providerSession);
	});

	it("admits IRC messages again after a switch back to the journal a /clear left without its boundary, which it reads whole", async () => {
		// If this regresses, the block a failed boundary write sets outlives its reason: the session reads that journal
		// whole again, and still refuses every write to the instance it runs.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const firstFile = sessionManager.getSessionFile();
		expect(firstFile).toBeDefined();
		const boundary = vi.spyOn(sessionManager, "appendResetBoundary").mockImplementationOnce(() => {
			throw new Error("boundary append failed");
		});
		expectClearReported(await clearReporting(live), "boundary append failed");
		boundary.mockRestore();
		const afterClear = await live.holdIrcMessages([
			{ ...ircMessage("e-then", "E-THEN"), toInstance: live.instanceId },
		]);
		expect(await live.newSession()).toBe(true);
		const onNew = await live.holdIrcMessages([{ ...ircMessage("e-new", "E-NEW"), toInstance: live.instanceId }]);
		const switched = await live.switchSession(firstFile!);
		const seed = mentions(live.agent.state.messages, "Review the change and report.");
		const back = await live.holdIrcMessages([{ ...ircMessage("e-back", "E-BACK"), toInstance: live.instanceId }]);
		const report = JSON.stringify({ afterClear, onNew, switched, seed, back });
		expect(afterClear, report).toEqual({ failed: expect.stringContaining("could not write its reset boundary") });
		expect(onNew, report).toBe("held");
		expect(switched, report).toBe(true);
		// The journal it switched back to has no boundary: the session runs the whole old conversation again.
		expect(seed, report).toBeGreaterThan(0);
		expect(back, report).toBe("held");
	});

	/**
	 * Holds the next read of the session's history until `release`: the session's queued transcript writes wait behind
	 * it. The read is the one the message end of `name`, emitted here, starts.
	 */
	function blockNextHistoryRead(live: AgentSession, name: string) {
		const manager = live.sessionManager;
		const readHistory = manager.withHistory.bind(manager);
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const spy = vi.spyOn(manager, "withHistory").mockImplementationOnce(async read => {
			reached.resolve();
			await gate.promise;
			return await readHistory(read);
		});
		live.agent.emitExternalEvent({
			type: "message_end",
			message: { role: "user", content: name, timestamp: Date.now() },
		});
		return {
			reached: reached.promise,
			release: () => gate.resolve(),
			restore: () => {
				gate.resolve();
				spy.mockRestore();
			},
		};
	}

	/** The `irc:incoming` record of `body` in `file`, and the hold record that names its delivery. */
	function heldRecordsIn(file: string, body: string): { incoming: boolean; marker: boolean } {
		const entries = fs
			.readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		const incoming = entries.find(
			entry => entry.customType === "irc:incoming" && JSON.stringify(entry).includes(body),
		);
		const deliveryId = (incoming as { details?: { id?: string } } | undefined)?.details?.id;
		const marker = entries.find(
			entry =>
				entry.customType === "irc:held" && deliveryId !== undefined && entry.details?.ids?.includes(deliveryId),
		);
		return { incoming: incoming !== undefined, marker: marker !== undefined };
	}

	for (const transition of ["none", "clear", "new"] as const) {
		it(`answers a held write \`held\` with both its records on the journal it was sent to, when its queued write meets /${transition}`, async () => {
			// If this regresses, /new aborts the run while the held write's records wait in the session's write queue:
			// the abort's new prompt generation discards them, and the sender still reads `held` for a message the
			// journal never got.
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const file = sessionManager.getSessionFile();
			const instance = live.instanceId;
			if (!file) throw new Error("expected a durable original journal");
			const body = `HELD-WRITE-QUEUED-AT-${transition.toUpperCase()}`;
			const history = blockNextHistoryRead(live, `HISTORY-READ-AHEAD-OF-${transition.toUpperCase()}`);
			const enqueue = live.holdIrcMessages.bind(live);
			const accepted = Promise.withResolvers<string>();
			const holdProbe = vi.spyOn(live, "holdIrcMessages").mockImplementationOnce((...args) => {
				const writing = enqueue(...args);
				accepted.resolve("queued");
				return writing;
			});
			let aborted = false;
			const abort = live.abort.bind(live);
			const abortProbe = vi.spyOn(live, "abort").mockImplementationOnce((...args) => {
				aborted = true;
				return abort(...args);
			});
			let ending: Promise<unknown> | undefined;
			let sending: Promise<IrcDeliveryReceipt> | undefined;
			let receipt: IrcDeliveryReceipt | undefined;
			let records: { incoming: boolean; marker: boolean } | undefined;
			try {
				expect(
					await within(
						history.reached.then(() => "history blocked"),
						4_000,
					),
				).toBe("history blocked");
				sending = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: instance, body });
				expect(await within(accepted.promise, 4_000)).toBe("queued");
				expect(fs.readFileSync(file, "utf8")).not.toContain(body);
				if (transition !== "none") {
					ending = transition === "new" ? live.newSession() : live.resetSessionContext();
					// The transition is under way: it waits for the held write, or (before this fix) /new aborted.
					expect(await waitFor(() => live.isWaitingForStore || aborted, 4_000)).toBe(true);
				}
				history.release();
				receipt = await sending;
				if (ending) expect(await ending).toBeTruthy();
				records = heldRecordsIn(file, body);
				if (transition === "new") expect(sessionManager.getSessionFile()).not.toBe(file);
			} finally {
				history.restore();
				abortProbe.mockRestore();
				holdProbe.mockRestore();
				await Promise.allSettled([ending, sending]);
			}
			const report = JSON.stringify({ transition, receipt, records });
			expect(receipt?.outcome, report).toBe("held");
			expect(records, report).toEqual({ incoming: true, marker: true });
		}, 25_000);
	}

	it("answers a held write `failed`, never `held`, when a stop discards its queued records before they reach the journal", async () => {
		// If this regresses, the user's Esc while the held write's records wait in the session's write queue discards
		// them (the stop's new prompt generation), and the sender reads `held` for a message the journal never got.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("expected a durable original journal");
		const body = "HELD-WRITE-QUEUED-AT-A-STOP";
		const history = blockNextHistoryRead(live, "HISTORY-READ-AHEAD-OF-A-STOP");
		const enqueue = live.holdIrcMessages.bind(live);
		const accepted = Promise.withResolvers<string>();
		const holdProbe = vi.spyOn(live, "holdIrcMessages").mockImplementationOnce((...args) => {
			const writing = enqueue(...args);
			accepted.resolve("queued");
			return writing;
		});
		let receipt: IrcDeliveryReceipt | undefined;
		let stopping: Promise<void> | undefined;
		try {
			expect(
				await within(
					history.reached.then(() => "history blocked"),
					4_000,
				),
			).toBe("history blocked");
			const sending = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: live.instanceId, body });
			expect(await within(accepted.promise, 4_000)).toBe("queued");
			stopping = live.abort();
			await Bun.sleep(50);
			history.release();
			receipt = await sending;
			await stopping;
		} finally {
			history.restore();
			holdProbe.mockRestore();
			await stopping;
		}
		await sessionManager.flush();
		const records = heldRecordsIn(file, body);
		const report = JSON.stringify({ receipt, records });
		// The receipt says `held` exactly when the journal has the records.
		expect(receipt?.outcome === "held", report).toBe(records.incoming && records.marker);
		if (receipt?.outcome !== "held") expect(receipt?.error, report).toContain("not held");
	}, 25_000);

	for (const lateEvent of [false, true]) {
		it(`stops /new at the user's cancel while the store stalls, ${lateEvent ? "with" : "without"} an event the agent emitted meanwhile`, async () => {
			// If this regresses, the rollback of the cancelled /new writes the event it kept through the store that does
			// not answer, and waits for that write: the cancel leaves /new pending until the store answers.
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const before = { instance: live.instanceId, file: sessionManager.getSessionFile() };
			const history = blockNextHistoryRead(live, "HISTORY-READ-AHEAD-OF-NEW");
			const { restore: restoreFlush } = stallFlushes(sessionManager);
			let ending: Promise<string> | undefined;
			let early: string | undefined;
			let after: typeof before | undefined;
			try {
				expect(
					await within(
						history.reached.then(() => "history blocked"),
						4_000,
					),
				).toBe("history blocked");
				ending = live.newSession().then(result => `resolved ${String(result)}`, String);
				expect(await waitFor(() => live.isWaitingForStore, 4_000)).toBe(true);
				if (lateEvent) {
					live.agent.emitExternalEvent({
						type: "message_end",
						message: { role: "user", content: "EVENT-EMITTED-WHILE-NEW-WAITS", timestamp: Date.now() },
					});
				}
				expect(live.cancelStoreWaits()).toBe(true);
				early = await within(ending, 2_000);
				after = { instance: live.instanceId, file: sessionManager.getSessionFile() };
			} finally {
				history.restore();
				restoreFlush();
				await ending;
			}
			const report = JSON.stringify({ lateEvent, early, after, before, eventual: await ending });
			expect(early, report).toContain("/new was cancelled");
			expect(early, report).toContain("The conversation is unchanged");
			expect(after, report).toEqual(before);
		}, 25_000);
	}

	it(
		"keeps a held write whose sender's wait passed the store's bound ahead of the boundary of a /clear that follows",
		async () => {
			// If this regresses, the sender's bound ends the session's tracking of the write: a /clear then writes its
			// reset boundary, and the stalled write lands after it, in the conversation the clear started.
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("expected a durable original journal");
			const instance = live.instanceId;
			const oldBody = "HELD-WRITE-PAST-THE-SENDER-BOUND";
			const newBody = "HELD-WRITE-OF-THE-CLEARED-CONVERSATION";
			const history = blockNextHistoryRead(live, "HISTORY-READ-AHEAD-OF-THE-WRITE");
			let clear: Promise<unknown> | undefined;
			let outcome: Record<string, unknown> = {};
			try {
				expect(
					await within(
						history.reached.then(() => "history blocked"),
						4_000,
					),
				).toBe("history blocked");
				const sent = await within(
					bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: instance, body: oldBody }),
					SESSION_LEASE_EXPIRY_MS + 8_000,
				);
				expect(sent).not.toBe("pending");
				if (sent === "pending") throw new Error("the sender did not observe its bound");
				expect(sent.outcome).toBe("failed");
				expect(sent.error).toContain("Send it again");
				expect(fs.readFileSync(file, "utf8")).not.toContain(oldBody);
				clear = live.resetSessionContext();
				const clearedBeforeRelease = await within(
					clear.then(value => (value ? "cleared" : "refused"), String),
					2_000,
				);
				history.release();
				await clear;
				expect(live.instanceId).not.toBe(instance);
				const drain = await live.holdIrcMessages([ircMessage("cleared-conversation-write", newBody)]);
				expect(drain).toBe("held");
				expect(sessionManager.getSessionFile()).toBe(file);
				const entries = (await reopen(sessionManager)).getEntries();
				outcome = {
					sent,
					clearedBeforeRelease,
					boundaryAt: entries.findLastIndex(entry => entry.type === "reset_boundary"),
					newAt: entries.findIndex(entry => JSON.stringify(entry).includes(newBody)),
					oldAt: entries.findIndex(entry => JSON.stringify(entry).includes(oldBody)),
				};
			} finally {
				history.restore();
				await clear?.catch(() => {});
			}
			const report = JSON.stringify(outcome);
			expect(outcome.boundaryAt as number, report).toBeGreaterThanOrEqual(0);
			expect(outcome.newAt as number, report).toBeGreaterThan(outcome.boundaryAt as number);
			expect(outcome.oldAt as number, report).toBeLessThan(outcome.boundaryAt as number);
		},
		SESSION_LEASE_EXPIRY_MS + 30_000,
	);

	it("tells the sender of a held write refused during a pending /clear that the /clear is in progress", async () => {
		// If this regresses, the sender reads that the recipient started another conversation, while the /clear can
		// still stop and leave the conversation the message was sent to as it was.
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const prior = live.instanceId;
		const file = sessionManager.getSessionFile();
		const { stall, restore } = stallFlushes(sessionManager);
		let initial: Promise<IrcDeliveryReceipt> | undefined;
		let clear: Promise<string> | undefined;
		let refused: IrcDeliveryReceipt | undefined;
		try {
			initial = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: prior, body: "HELD-WRITE-IN-PROGRESS" });
			expect(await waitFor(() => stall.hung > 0, 4_000)).toBe(true);
			clear = live.resetSessionContext().then(result => `resolved ${String(result)}`, String);
			expect(await waitFor(() => live.isWaitingForStore, 4_000)).toBe(true);
			const toInstance = live.instanceId;
			expect(toInstance).not.toBe(prior);
			refused = await bus.send({ from: PEER_ID, to: AGENT_ID, toInstance, body: "SENT-DURING-A-PENDING-CLEAR" });
			expect(refused.outcome).toBe("failed");
			expect(live.cancelStoreWaits()).toBe(true);
			expect(await clear).toContain("The conversation is unchanged");
		} finally {
			restore();
			await clear;
		}
		expect((await initial)?.outcome).toBe("held");
		expect({ instance: live.instanceId, file: sessionManager.getSessionFile() }).toEqual({ instance: prior, file });
		const retry = await bus.send({
			from: PEER_ID,
			to: AGENT_ID,
			toInstance: prior,
			body: "SENT-DURING-A-PENDING-CLEAR",
		});
		const report = JSON.stringify({ refused, retry });
		expect(retry.outcome, report).toBe("held");
		expect(refused?.error, report).not.toContain("started another conversation");
		expect(refused?.error, report).toContain("a /clear is in progress");
	}, 20_000);

	for (const cancel of [true, false] as const) {
		it(`${cancel ? "does not stop /clear at an Esc" : "finishes /clear"} while the store holds the flush of its reset boundary, and admits peer messages once it has it`, async () => {
			// If this regresses, an Esc during the boundary's flush, after the drop, fails the /clear although the store
			// writes the boundary: the session then refuses every peer message until /new, /resume or another /clear.
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const journal = sessionManager.getSessionFile();
			if (!journal) throw new Error("expected a durable original journal");
			const before = live.instanceId;
			const { stall, restore } = stallFlushes(sessionManager);
			let outcome: Record<string, unknown> | undefined;
			try {
				const clear = live.resetSessionContext().then(
					() => "resolved",
					(error: unknown) => String(error),
				);
				// No held write was admitted: /clear drops the conversation and waits only on the flush of its boundary.
				expect(await waitFor(() => stall.hung > 0, 4_000)).toBe(true);
				const cancelled = cancel ? live.cancelStoreWaits() : false;
				const early = await within(clear, 1_000);
				// The store finishes: the boundary write it was given lands.
				restore();
				const cleared = await within(clear, 5_000);
				await sessionManager.flush();
				const receipt = await bus.send({
					from: PEER_ID,
					to: AGENT_ID,
					toInstance: live.instanceId,
					body: `SENT-ONCE-THE-STORE-HAS-THE-BOUNDARY-${cancel ? "ESC" : "NO-ESC"}`,
				});
				outcome = {
					cancelled,
					early,
					cleared,
					boundary: fs.readFileSync(journal, "utf8").includes('"type":"reset_boundary"'),
					instanceChanged: live.instanceId !== before,
					receiptFailed: receipt.outcome === "failed",
				};
			} finally {
				restore();
				await live.waitForIdle();
			}
			const report = JSON.stringify(outcome);
			expect(outcome, report).toEqual({
				cancelled: false,
				early: "pending",
				cleared: "resolved",
				boundary: true,
				instanceChanged: true,
				receiptFailed: false,
			});
		});
	}

	for (const ended of ["cancel", "bound"] as const) {
		it(
			`stops /new at the ${ended === "cancel" ? "user's cancel" : "store's write bound"} while the store does not open the new transcript, with the conversation unchanged`,
			async () => {
				// If this regresses, /new waits without a bound for the store to open the new transcript, and the user's
				// Esc does not end that wait.
				const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
				expect(await handedBack()).toBe(true);
				const before = { instance: live.instanceId, file: sessionManager.getSessionFile() };
				const ensureOnDisk = sessionManager.ensureOnDisk.bind(sessionManager);
				const gate = Promise.withResolvers<void>();
				let opening = 0;
				const open = vi.spyOn(sessionManager, "ensureOnDisk").mockImplementation(async () => {
					opening++;
					await gate.promise;
					return await ensureOnDisk();
				});
				let ending: Promise<string> | undefined;
				let early: string | undefined;
				let after: typeof before | undefined;
				try {
					ending = live.newSession().then(result => `resolved ${String(result)}`, String);
					expect(await waitFor(() => opening > 0, 4_000)).toBe(true);
					if (ended === "cancel") {
						expect(live.cancelStoreWaits()).toBe(true);
						early = await within(ending, 2_000);
					} else {
						early = await within(ending, SESSION_LEASE_EXPIRY_MS + 5_000);
					}
					after = { instance: live.instanceId, file: sessionManager.getSessionFile() };
				} finally {
					gate.resolve();
					open.mockRestore();
					await ending;
				}
				await sessionManager.flush();
				const report = JSON.stringify({ ended, early, before, after, file: sessionManager.getSessionFile() });
				expect(early, report).toContain(ended === "cancel" ? "/new was cancelled" : "/new stopped");
				expect(early, report).toContain("The conversation is unchanged");
				expect(after, report).toEqual(before);
				// The store's late answer moves nothing: the session stays on the journal it had, and takes held writes.
				expect(sessionManager.getSessionFile(), report).toBe(before.file);
				const later = await bus.send({
					from: PEER_ID,
					to: AGENT_ID,
					toInstance: before.instance,
					body: `AFTER-${ended}`,
				});
				expect(later.outcome, report).toBe("held");
			},
			SESSION_LEASE_EXPIRY_MS + 30_000,
		);
	}

	it("never switches the manager to a new session once its caller rolled it back during the switch", async () => {
		// If this regresses, a /new that stopped at its bound on the store rolls the manager back, and the manager's
		// switch, still running, moves it to a new journal afterwards, under a session that runs the old conversation.
		const manager = finishedTaskJournal();
		await manager.flush();
		const before = { file: manager.getSessionFile(), id: manager.getSessionId() };
		const checkpoint = manager.captureRestorableState();
		const switching = manager.newSession();
		manager.restoreState(checkpoint);
		const outcome = await switching.then(
			file => `switched to ${String(file)}`,
			(error: unknown) => String(error),
		);
		const report = JSON.stringify({ outcome, before, file: manager.getSessionFile(), id: manager.getSessionId() });
		expect(outcome, report).toContain("abandoned");
		expect({ file: manager.getSessionFile(), id: manager.getSessionId() }, report).toEqual(before);
	});

	/** A recipient with no held messages, so a send to it takes the live path ({@link AgentSession.deliverIrcMessage}). */
	async function liveRecipient() {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
		registry.register({
			id: PEER_ID,
			displayName: "peer",
			kind: "sub",
			parentId: PARENT_ID,
			session: null,
			status: "parked",
		});
		const started = await rows.start(
			{
				model: rows.sol,
				agentId: AGENT_ID,
				parentAgentId: PARENT_ID,
				taskDepth: 1,
				sessionManager: finishedTaskJournal(),
			},
			{},
			() => OK,
		);
		registry.setStatus(AGENT_ID, "idle");
		return started;
	}

	it("tells the sender of a live send refused during a /new that can still roll back why it was refused", async () => {
		// If this regresses, the sender reads that the name moved to another session while the session it addressed
		// still runs the conversation it addressed, and its retry goes nowhere.
		const { live, sessionManager } = await liveRecipient();
		const before = { instance: live.instanceId, file: sessionManager.getSessionFile() };
		const { stall, restore } = stallFlushes(sessionManager);
		let ending: Promise<string> | undefined;
		let refused: IrcDeliveryReceipt | undefined;
		let early: string | undefined;
		let after: typeof before | undefined;
		try {
			ending = live.newSession().then(result => `resolved ${String(result)}`, String);
			expect(await waitFor(() => live.isWaitingForStore, 4_000)).toBe(true);
			expect(stall.hung).toBeGreaterThan(0);
			refused = await bus.send({ from: PEER_ID, to: AGENT_ID, body: "LIVE-SEND-DURING-PENDING-NEW" });
			expect(live.cancelStoreWaits()).toBe(true);
			early = await within(ending, 2_000);
			after = { instance: live.instanceId, file: sessionManager.getSessionFile() };
		} finally {
			restore();
			await ending;
		}
		const retry = await bus.send({ from: PEER_ID, to: AGENT_ID, body: "LIVE-SEND-AFTER-CANCELLED-NEW" });
		await live.waitForIdle();
		const report = JSON.stringify({ refused, retry, early, after, before });
		// The row saw the rollback and the refusal.
		expect(early, report).toContain("The conversation is unchanged");
		expect(after, report).toEqual(before);
		expect(refused?.outcome, report).toBe("failed");
		// The control in this row: the same session, unchanged, takes the same send afterwards.
		expect(retry.outcome, report).not.toBe("failed");
		expect(refused?.error, report).not.toContain("is no longer the agent session");
		expect(refused?.error, report).toContain("is in progress in its session");
	}, 25_000);

	it("tells the sender addressing the instance a committed /new left that it is no longer that session", async () => {
		// The control for the two rows around this one: a transition that did commit reads as the name having moved.
		const { live } = await liveRecipient();
		const old = live.instanceId;
		expect(await live.newSession()).toBe(true);
		expect(live.instanceId).not.toBe(old);
		const refused = await bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: old, body: "SEND-TO-LEFT-INSTANCE" });
		const report = JSON.stringify({ refused, old, now: live.instanceId });
		expect(refused.outcome, report).toBe("failed");
		expect(refused.error, report).toContain("is no longer the agent session");
	}, 25_000);

	it("tells the sender of a live send after a /clear whose boundary failed why it was refused", async () => {
		// If this regresses, a session whose /clear left no reset boundary reads to its senders as a name that moved.
		const { live, sessionManager } = await liveRecipient();
		const old = live.instanceId;
		const boundary = vi.spyOn(sessionManager, "appendResetBoundary").mockImplementationOnce(() => {
			throw new Error("boundary append failed");
		});
		try {
			expectClearReported(await clearReporting(live), "boundary append failed");
		} finally {
			boundary.mockRestore();
		}
		const cleared = live.instanceId;
		const refused = await bus.send({
			from: PEER_ID,
			to: AGENT_ID,
			toInstance: cleared,
			body: "LIVE-SEND-NO-BOUNDARY",
		});
		const report = JSON.stringify({ refused, old, cleared, now: live.instanceId });
		expect(cleared, report).not.toBe(old);
		expect(live.instanceId, report).toBe(cleared);
		expect(refused.outcome, report).toBe("failed");
		expect(refused.error, report).not.toContain("is no longer the agent session");
	}, 25_000);

	/**
	 * A held write admitted before a switch, whose records are still in
	 * the session's write queue when the switch pauses the agent's events and takes its checkpoint. The pause keeps
	 * them ({@link AgentEventPause} `keepWrite`), and its release to the journal the switch left writes them there
	 * (`#releaseKept` -> `#writeToLeftJournal`, whose result nothing reads), so the records' `#unlandedHeldRecords`
	 * mark is never cleared and the sender reads `{ failed }` for a message the journal has. A sender that reads
	 * `failed` sends the message again, and the journal then holds it twice.
	 */
	it("answers a held write `held`, not `failed`, when a switch lands its records in the journal it was sent to", async () => {
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		// Two durable journals of this session: `target` is the one the switch moves to, `file` the one it leaves,
		// which is the journal the held write below is sent to.
		const target = sessionManager.getSessionFile();
		expect(await live.newSession()).toBe(true);
		const file = sessionManager.getSessionFile();
		if (!target || !file || target === file) throw new Error("expected two durable journals");
		const body = "HELD-WRITE-QUEUED-AT-A-SWITCH";
		const history = blockNextHistoryRead(live, "HISTORY-READ-AHEAD-OF-THE-SWITCH");
		expect(
			await within(
				history.reached.then(() => "history blocked"),
				4_000,
			),
		).toBe("history blocked");
		// Admitted before the switch starts; its records queue behind the blocked read, so the switch meets them.
		const holding = live.holdIrcMessages([{ ...ircMessage("s-switch", body), toInstance: live.instanceId }]).then(
			outcome => outcome as IrcHoldOutcome | string,
			(error: unknown) => `threw ${String(error)}`,
		);
		expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").not.toContain(body);
		const captureState = sessionManager.captureState.bind(sessionManager);
		const admitHistory = sessionManager.admitHistory.bind(sessionManager);
		let checkpointed = false;
		let opened = false;
		// The switch holds the conversation in the same step as this call: from here its pause keeps every write.
		const capture = vi.spyOn(sessionManager, "captureState").mockImplementationOnce(() => {
			const state = captureState();
			checkpointed = true;
			return state;
		});
		// Past the move to the target journal, with the pause unreleased: the queued records reach the write path
		// here, inside the switch's own window.
		const admit = vi.spyOn(sessionManager, "admitHistory").mockImplementationOnce(async () => {
			await admitHistory();
			opened = true;
			history.release();
			await Bun.sleep(300);
		});
		let outcome: IrcHoldOutcome | string | undefined;
		let switched: unknown;
		let records: { incoming: boolean; marker: boolean } | undefined;
		let waited = false;
		try {
			const switching = live.switchSession(target);
			// Whichever the switch reaches first: a wait for the write it admitted, or its own window.
			waited = await waitFor(() => live.isWaitingForStore || opened, 8_000);
			history.release();
			switched = await switching;
			outcome = await holding;
			await sessionManager.flush();
			records = fs.existsSync(file) ? heldRecordsIn(file, body) : { incoming: false, marker: false };
		} finally {
			capture.mockRestore();
			admit.mockRestore();
			history.restore();
			await Promise.allSettled([holding]);
		}
		const report = JSON.stringify({ switched, outcome, records, waited, checkpointed, opened });
		expect(waited, report).toBe(true);
		expect(switched, report).toBe(true);
		// The instrument: the held write's two records are on the journal it was sent to.
		expect(records, report).toEqual({ incoming: true, marker: true });
		// The claim under test: the sender is told the message is held, not that its write was lost.
		expect(outcome, report).toBe("held");
	}, 40_000);

	/**
	 * The same shape as the switch row above, for
	 * `#branchIntoNewSession` — the copy path `branch()` and `fork(entryId)` both run. A held write admitted before
	 * the copy, whose records are still in the session's write queue when the copy pauses the agent's events and
	 * takes its checkpoint: the pause keeps them, and its release to the journal the copy left writes them there
	 * (`#releaseKept` -> `#writeToLeftJournal`, whose result nothing reads), so `#unlandedHeldRecords` keeps their
	 * mark and the sender reads `{ failed }` for a message that journal has, and sends it again.
	 */
	it("answers a held write `held`, not `failed`, when a copy of the conversation lands its records in the journal it was sent to", async () => {
		const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
		expect(await handedBack()).toBe(true);
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("expected a durable original journal");
		// The copy starts at the conversation's first user message, so the branch's leaf is this journal's root and
		// the copy path takes its `sessionManager.newSession()` step, inside the pause's own window.
		const entries = sessionManager.getEntries() as readonly {
			id: string;
			type: string;
			parentId?: string | null;
			message?: { role?: string };
		}[];
		const root = entries.find(entry => entry.type === "message" && entry.message?.role === "user" && !entry.parentId);
		if (!root)
			throw new Error(`expected a root user entry, found ${JSON.stringify(entries.map(e => [e.type, e.parentId]))}`);
		const body = "HELD-WRITE-QUEUED-AT-A-COPY";
		const history = blockNextHistoryRead(live, "HISTORY-READ-AHEAD-OF-THE-COPY");
		expect(
			await within(
				history.reached.then(() => "history blocked"),
				4_000,
			),
		).toBe("history blocked");
		// Admitted before the copy starts; its records queue behind the blocked read, so the copy meets them.
		const holding = live.holdIrcMessages([{ ...ircMessage("c-copy", body), toInstance: live.instanceId }]).then(
			outcome => outcome as IrcHoldOutcome | string,
			(error: unknown) => `threw ${String(error)}`,
		);
		expect(fs.readFileSync(file, "utf8")).not.toContain(body);
		const newSession = sessionManager.newSession.bind(sessionManager);
		let opened = false;
		// Inside the copy's window: the pause is in place, the conversation is held, and the records reach the write
		// path here, before the copy publishes and releases the pause to the journal it leaves.
		const minted = vi.spyOn(sessionManager, "newSession").mockImplementationOnce(async (...args) => {
			const result = await newSession(...args);
			opened = true;
			history.release();
			await Bun.sleep(300);
			return result;
		});
		let outcome: IrcHoldOutcome | string | undefined;
		let branched: unknown;
		let records: { incoming: boolean; marker: boolean } | undefined;
		let waited = false;
		try {
			const branching = live.branch(root.id);
			// Whichever the copy reaches first: a wait for the write it admitted, or its own window.
			waited = await waitFor(() => live.isWaitingForStore || opened, 8_000);
			history.release();
			branched = await branching;
			outcome = await holding;
			await sessionManager.flush();
			records = fs.existsSync(file) ? heldRecordsIn(file, body) : { incoming: false, marker: false };
		} finally {
			minted.mockRestore();
			history.restore();
			await Promise.allSettled([holding]);
		}
		const report = JSON.stringify({ branched, outcome, records, waited, opened, left: file });
		expect(waited, report).toBe(true);
		expect((branched as { cancelled?: boolean } | undefined)?.cancelled, report).toBe(false);
		expect(sessionManager.getSessionFile(), report).not.toBe(file);
		// The instrument: the held write's two records are on the journal it was sent to.
		expect(records, report).toEqual({ incoming: true, marker: true });
		// The claim under test: the sender is told the message is held, not that its write was lost.
		expect(outcome, report).toBe("held");
	}, 40_000);
	for (const late of [false, true]) {
		it(`answers held for records that a /btw promotion leaves on the original journal (${late ? "two overlapping sends" : "one send"})`, async () => {
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("expected a durable original journal");
			const id = sessionManager.getSessionId();
			const answer = live.agent.state.messages.findLast(
				message => message.role === "assistant" && message.stopReason === "stop",
			);
			if (!answer || answer.role !== "assistant") throw new Error("expected the seed assistant reply");
			const firstBody = "READER-BTW-FIRST-HELD-WRITE";
			const lateBody = "READER-BTW-LATE-HELD-WRITE";
			const firstFlushReached = Promise.withResolvers<void>();
			const firstFlushRelease = Promise.withResolvers<void>();
			const copyReached = Promise.withResolvers<void>();
			const copyRelease = Promise.withResolvers<void>();
			const flush = sessionManager.flush.bind(sessionManager);
			const flushSpy = vi.spyOn(sessionManager, "flush").mockImplementationOnce(async () => {
				await flush();
				firstFlushReached.resolve();
				await firstFlushRelease.promise;
			});
			const reset = SessionMemory.prototype.resetContextForNewTranscript;
			const resetSpy = vi
				.spyOn(SessionMemory.prototype, "resetContextForNewTranscript")
				.mockImplementationOnce(async function (this: SessionMemory) {
					copyReached.resolve();
					await copyRelease.promise;
					await reset.call(this);
				});
			const first = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: live.instanceId, body: firstBody });
			let second: Promise<IrcDeliveryReceipt> | undefined;
			let promotion: Promise<{ cancelled: boolean; sessionFile: string | undefined }> | undefined;
			let history: { reached: Promise<void>; release(): void; restore(): void } | undefined;
			try {
				await firstFlushReached.promise;
				expect(heldRecordsIn(file, firstBody)).toEqual({ incoming: true, marker: true });
				const leaf = sessionManager.getLeafId();
				if (!leaf) throw new Error("expected the authorized leaf");
				promotion = live.branchFromBtw("Promote /btw answer", answer, leaf, id);
				void promotion.catch(() => undefined);
				expect(await waitFor(() => live.isWaitingForStore, 4_000)).toBe(true);
				if (late) {
					history = blockNextHistoryRead(live, "READER-BTW-HISTORY-GATE");
					await history.reached;
					const accepted = Promise.withResolvers<void>();
					const enqueue = live.holdIrcMessages.bind(live);
					vi.spyOn(live, "holdIrcMessages").mockImplementationOnce((...args) => {
						const writing = enqueue(...args);
						accepted.resolve();
						return writing;
					});
					second = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: live.instanceId, body: lateBody });
					await accepted.promise;
					expect(heldRecordsIn(file, lateBody)).toEqual({ incoming: false, marker: false });
					expect(sessionManager.getLeafId()).toBe(leaf);
				}
				firstFlushRelease.resolve();
				await copyReached.promise;
				const candidate = sessionManager.getSessionFile();
				expect(candidate).not.toBe(file);
				expect(live.isSessionTransitioning).toBe(true);
				history?.release();
				const secondReceipt = await second;
				copyRelease.resolve();
				const result = await promotion;
				await sessionManager.flush();
				expect(result).toEqual({ cancelled: false, sessionFile: candidate });
				expect((await first).outcome).toBe("held");
				if (late) {
					// The copy refuses IRC from its start until its commit (wake b518d401: a report bound to the
					// conversation left is not delivered into the copy), so the second send is refused, and says which
					// transition to wait for; neither journal holds it.
					const records = heldRecordsIn(file, lateBody);
					const inCopy = heldRecordsIn(candidate!, lateBody);
					const report = JSON.stringify({ records, inCopy, secondReceipt, file, candidate, result });
					expect(records, report).toEqual({ incoming: false, marker: false });
					expect(inCopy, report).toEqual({ incoming: false, marker: false });
					expect(secondReceipt?.outcome, report).toBe("failed");
					expect(secondReceipt?.error, report).toContain("is in progress in its session");
					expect(secondReceipt?.error, report).toContain("a /btw promotion is in progress");
				}
			} finally {
				firstFlushRelease.resolve();
				history?.restore();
				copyRelease.resolve();
				await Promise.allSettled([first, second, promotion]);
				vi.restoreAllMocks();
				flushSpy.mockRestore();
				resetSpy.mockRestore();
			}
		}, 20_000);
	}
	for (const late of [false, true]) {
		it(`answers held for records that a branch at an entry leaves on the original journal (${late ? "two overlapping sends" : "one send"})`, async () => {
			const { live, sessionManager } = await strand({ journal: true, cooldownMs: LONG_COOLDOWN_MS });
			expect(await handedBack()).toBe(true);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("expected a durable original journal");
			const firstBody = "READER-BTW-FIRST-HELD-WRITE";
			const lateBody = "READER-BTW-LATE-HELD-WRITE";
			const firstFlushReached = Promise.withResolvers<void>();
			const firstFlushRelease = Promise.withResolvers<void>();
			const copyReached = Promise.withResolvers<void>();
			const copyRelease = Promise.withResolvers<void>();
			const flush = sessionManager.flush.bind(sessionManager);
			const flushSpy = vi.spyOn(sessionManager, "flush").mockImplementationOnce(async () => {
				await flush();
				firstFlushReached.resolve();
				await firstFlushRelease.promise;
			});
			const reset = SessionMemory.prototype.resetContextForNewTranscript;
			const resetSpy = vi
				.spyOn(SessionMemory.prototype, "resetContextForNewTranscript")
				.mockImplementationOnce(async function (this: SessionMemory) {
					copyReached.resolve();
					await copyRelease.promise;
					await reset.call(this);
				});
			const first = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: live.instanceId, body: firstBody });
			let second: Promise<IrcDeliveryReceipt> | undefined;
			let promotion: Promise<{ cancelled: boolean }> | undefined;
			let history: { reached: Promise<void>; release(): void; restore(): void } | undefined;
			try {
				await firstFlushReached.promise;
				expect(heldRecordsIn(file, firstBody)).toEqual({ incoming: true, marker: true });
				const leaf = sessionManager.getLeafId();
				if (!leaf) throw new Error("expected the authorized leaf");
				const rootUser = sessionManager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "user" && !entry.parentId);
				if (!rootUser) throw new Error("expected the first user entry");
				promotion = live.branch(rootUser.id);
				void promotion.catch(() => undefined);
				expect(await waitFor(() => live.isWaitingForStore, 4_000)).toBe(true);
				if (late) {
					history = blockNextHistoryRead(live, "READER-BTW-HISTORY-GATE");
					await history.reached;
					const accepted = Promise.withResolvers<void>();
					const enqueue = live.holdIrcMessages.bind(live);
					vi.spyOn(live, "holdIrcMessages").mockImplementationOnce((...args) => {
						const writing = enqueue(...args);
						accepted.resolve();
						return writing;
					});
					second = bus.send({ from: PEER_ID, to: AGENT_ID, toInstance: live.instanceId, body: lateBody });
					await accepted.promise;
					expect(heldRecordsIn(file, lateBody)).toEqual({ incoming: false, marker: false });
					expect(sessionManager.getLeafId()).toBe(leaf);
				}
				firstFlushRelease.resolve();
				await copyReached.promise;
				const candidate = sessionManager.getSessionFile();
				expect(candidate).not.toBe(file);
				expect(live.isSessionTransitioning).toBe(true);
				history?.release();
				const secondReceipt = await second;
				copyRelease.resolve();
				const result = await promotion;
				await sessionManager.flush();
				expect(result.cancelled).toBe(false);
				expect(live.sessionFile).toBe(candidate);
				expect((await first).outcome).toBe("held");
				if (late) {
					// The copy refuses IRC from its start until its commit (wake b518d401: a report bound to the
					// conversation left is not delivered into the copy), so the second send is refused, and says which
					// transition to wait for; neither journal holds it.
					const records = heldRecordsIn(file, lateBody);
					const inCopy = heldRecordsIn(candidate!, lateBody);
					const report = JSON.stringify({ records, inCopy, secondReceipt, file, candidate, result });
					expect(records, report).toEqual({ incoming: false, marker: false });
					expect(inCopy, report).toEqual({ incoming: false, marker: false });
					expect(secondReceipt?.outcome, report).toBe("failed");
					expect(secondReceipt?.error, report).toContain("is in progress in its session");
					expect(secondReceipt?.error, report).toContain("a branch is in progress");
				}
			} finally {
				firstFlushRelease.resolve();
				history?.restore();
				copyRelease.resolve();
				await Promise.allSettled([first, second, promotion]);
				vi.restoreAllMocks();
				flushSpy.mockRestore();
				resetSpy.mockRestore();
			}
		}, 20_000);
	}
});
