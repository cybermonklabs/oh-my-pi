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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
			first?: IrcMessage;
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
			expect(await live.deliverIrcMessage(options.first ?? ircMessage("m1", FIRST))).toBe("woken");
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
	 * fallback, Opus, cools for {@link COOLDOWN_MS}; Sol itself cools for a minute unless it fails first. The peer's
	 * message wakes a turn; this returns once the turn ended on its route stop.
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
				"retry.maxRetries": 0,
				"retry.modelFallback": true,
				"retry.fallbackChains": { [SOL_ROUTE]: [OPUS_ROUTE] },
			},
			(model, attempt) => (failFirst && model.identity.class === "openai" && attempt === 1 ? OVERLOADED : OK),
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
});
