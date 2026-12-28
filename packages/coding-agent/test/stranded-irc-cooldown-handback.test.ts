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
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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
	requestText,
	SOL_ROUTE,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "stranded-irc-cooldown-handback" });

const AGENT_ID = "CooledSub";
const PEER_ID = "Peer";
const PARENT_ID = "Main";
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
		vi.spyOn(live, "holdIrcMessages").mockImplementation(async messages => {
			if (messages.some(message => message.body === older)) {
				olderWriting = true;
				await finishOlderWrite.promise;
			}
			await hold(messages);
			if (messages.some(message => message.body === newer)) newerWritten = true;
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
	 * run's first request calls a tool (`replied`: a peer message that answers the peer; else a read), and the route
	 * cools for {@link COOLDOWN_MS} once that tool has run, so the run's next request meets the route stop. A later
	 * request answers the peer when its input holds {@link FIRST}, else answers `ok`. The peer is live and keeps what
	 * reaches it.
	 */
	async function strandMidRun(replied: boolean) {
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
				if (attempt === 1) return replied ? replyToPeer : readNotes;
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
});
