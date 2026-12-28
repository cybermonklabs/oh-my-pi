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
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as ircBridge from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import {
	clockAt,
	lastRouteStopOf,
	OK,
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

	/**
	 * The subagent, idle and registered under its parent, its route cooling for `cooldownMs` (`untimed`: no route
	 * serving it and none cooling); the peer's message `first` wakes a turn, `during` runs at that turn's start, while
	 * it streams, and this returns once the turn ended on its route stop.
	 */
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
});
