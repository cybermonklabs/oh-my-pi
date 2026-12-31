/**
 * The IRC bus holds the messages a subagent's run took when a model cooldown stopped it before any request
 * (`IrcBus.holdUntil`), and delivers each again once the cooldown ends. These rows drive the bus alone, with its own
 * registry and stand-in sessions, on fake timers and a stepped clock; one row reads the platform's own timer.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import type { AgentLifecycleApi } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { Snowflake } from "@oh-my-pi/pi-utils";

/** The bus's shortest hold: a cooldown that already ended waits this long. */
const FLOOR_MS = 1_000;
/** The longest delay a timer takes; a longer one fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

interface Inbox {
	got: IrcMessage[];
	cards: CustomMessage[];
}

/**
 * A lifecycle that owns no registry, so the bus delivers straight to a live ref's session; `revive` stands in for its
 * revival of a parked one.
 */
interface StandInLifecycle {
	manages(): boolean;
	revive?: (id: string) => Promise<AgentSession>;
	ensureLive(id: string): Promise<AgentSession>;
}

function setup() {
	const registry = new AgentRegistry();
	const lifecycle: StandInLifecycle = {
		manages: () => false,
		ensureLive: id => {
			if (!lifecycle.revive) throw new Error(`no revival for "${id}"`);
			return lifecycle.revive(id);
		},
	};
	const bus = new IrcBus(registry, lifecycle as unknown as AgentLifecycleApi);
	/** A stand-in session that keeps each delivery (and, for the main agent, each relay card). */
	const inbox = (): { box: Inbox; session: AgentSession } => {
		const box: Inbox = { got: [], cards: [] };
		const session = {
			deliverIrcMessage: async (message: IrcMessage) => {
				box.got.push(message);
				return "woken";
			},
			emitIrcRelayObservation: (record: CustomMessage) => box.cards.push(record),
		} as unknown as AgentSession;
		return { box, session };
	};
	/** Registers a live recipient with a stand-in session. */
	const add = (id: string, kind: "main" | "sub" = "sub"): Inbox => {
		const { box, session } = inbox();
		registry.register({ id, displayName: id, kind, session, status: "idle" });
		return box;
	};
	return { registry, bus, add, inbox, lifecycle };
}

/** Fake timers and a clock that moves only with them; a negative step sets the wall clock back and fires nothing. */
function steppedClock(): (ms: number) => Promise<void> {
	vi.useFakeTimers();
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return async ms => {
		now += ms;
		if (ms > 0) vi.advanceTimersByTime(ms);
		// A delivery awaits its recipient's session, and a notice its sender's: let those settle.
		for (let turn = 0; turn < 50; turn++) await Promise.resolve();
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

let nextId = 0;
/** A message as the bus sent it: ids of the same width that grow in the order the rows make them. */
function message(from: string, to: string, body: string, ts: number): IrcMessage {
	return { id: String(++nextId).padStart(16, "0"), from, to, body, ts };
}

describe("IrcBus.holdUntil", () => {
	it("delivers the held messages again once the cooldown ends, to the agent that handed them back", async () => {
		const advance = steppedClock();
		const { bus, add } = setup();
		const sub = add("Sub");
		const held = message("Peer", "Sub", "a question", 10);
		bus.holdUntil("Sub", Date.now() + 5_000, [held]);
		await advance(4_999);
		expect(sub.got).toEqual([]);
		await advance(1);
		expect(sub.got).toEqual([{ ...held, resent: true }]);
	});

	// If this regresses, a later stop that hands back an older message has it answered after newer ones.
	it("delivers them in the order they were sent, whichever stop handed each back", async () => {
		const advance = steppedClock();
		const { bus, add } = setup();
		const sub = add("Sub");
		const earlier = message("Peer", "Sub", "a peer's earlier message", 10);
		const later = message("Main", "Sub", "the parent's later message", 20);
		bus.holdUntil("Sub", Date.now(), [later]);
		bus.holdUntil("Sub", Date.now(), [earlier, later]);
		await advance(FLOOR_MS);
		expect(sub.got.map(got => got.body)).toEqual([earlier.body, later.body]);
	});

	// If this regresses, a parent's message sent in the same millisecond as a peer's, after it, is answered first.
	it("orders two messages sent within one millisecond by their bus ids", async () => {
		const advance = steppedClock();
		const { bus, add } = setup();
		const sub = add("Sub");
		const ts = Date.now();
		// The ids the bus gives two sends in one millisecond: the same time, then the next sequence number.
		const [first, second] = [1, 2].map(seq => Snowflake.formatParts(ts - Snowflake.EPOCH_TIMESTAMP, seq));
		const peer: IrcMessage = { id: first!, from: "Peer", to: "Sub", body: "the peer's message", ts };
		const parent: IrcMessage = { id: second!, from: "Main", to: "Sub", body: "the parent's message", ts };
		bus.holdUntil("Sub", Date.now(), [parent]);
		bus.holdUntil("Sub", Date.now(), [peer]);
		await advance(FLOOR_MS);
		expect(sub.got.map(got => got.body)).toEqual([peer.body, parent.body]);
	});

	// If this regresses, of two messages sent in one millisecond, the one whose id came after the shared id
	// generator's sequence wrapped to 0 is answered first.
	it("orders two messages sent in one millisecond across the id generator's wrap", async () => {
		const advance = steppedClock();
		const { bus, add } = setup();
		const sub = add("Sub");
		const dt = Date.now() - Snowflake.EPOCH_TIMESTAMP;
		const next = Snowflake.next;
		const wrapping = [Snowflake.formatParts(dt, Snowflake.MAX_SEQUENCE), Snowflake.formatParts(dt, 0)];
		vi.spyOn(Snowflake, "next").mockImplementation(timestamp => wrapping.shift() ?? next(timestamp));
		await bus.send({ from: "Peer", to: "Sub", body: "the peer's message" });
		await bus.send({ from: MAIN_AGENT_ID, to: "Sub", body: "the parent's message" });
		const [peer, parent] = sub.got.splice(0);
		expect(peer!.ts).toBe(parent!.ts);
		bus.holdUntil("Sub", Date.now(), [parent!]);
		bus.holdUntil("Sub", Date.now(), [peer!]);
		await advance(FLOOR_MS);
		expect(sub.got.map(got => got.body)).toEqual(["the peer's message", "the parent's message"]);
	});

	// If this regresses, a message sent after the wall clock was set back is answered before the one sent before it.
	it("orders two messages by their sends when the wall clock goes back between them", async () => {
		const advance = steppedClock();
		const { bus, add } = setup();
		const sub = add("Sub");
		await bus.send({ from: "Peer", to: "Sub", body: "the peer's message" });
		await advance(-1);
		await bus.send({ from: MAIN_AGENT_ID, to: "Sub", body: "the parent's message" });
		const [peer, parent] = sub.got.splice(0);
		expect(parent!.ts).toBe(peer!.ts - 1);
		bus.holdUntil("Sub", Date.now(), [parent!]);
		bus.holdUntil("Sub", Date.now(), [peer!]);
		await advance(FLOOR_MS);
		expect(sub.got.map(got => got.body)).toEqual(["the peer's message", "the parent's message"]);
	});

	// If this regresses, an agent registered under a released agent's id answers that agent's message, and its sender
	// never learns that the agent it wrote to did not.
	it("gives another agent that took the id none of the held messages, and tells their sender", async () => {
		const advance = steppedClock();
		const { registry, bus, add } = setup();
		const peer = add("Peer");
		add("Sub");
		const createdAt = registry.get("Sub")!.createdAt;
		const held = message("Peer", "Sub", "a question for the first Sub", Date.now());
		bus.holdUntil("Sub", Date.now(), [held]);
		expect(registry.unregister("Sub")).toBe(true);
		// An agent registered afresh under the vacant id within the same millisecond: it has the first one's creation
		// time, as one restored from a transcript can.
		const replacement = add("Sub");
		expect(registry.get("Sub")!.createdAt).toBe(createdAt);
		await advance(FLOOR_MS);
		expect(replacement.got).toEqual([]);
		expect(peer.got).toHaveLength(1);
		expect(peer.got[0]).toMatchObject({ from: "Sub", to: "Peer", replyTo: held.id, wakeRelay: true });
		expect(peer.got[0]!.body).toContain("could not answer your message while every model it can use was cooling");
		expect(peer.got[0]!.body).toContain("another agent took that name");
	});

	it("keeps a replacement's own held messages apart from those of the agent before it", async () => {
		const advance = steppedClock();
		const { registry, bus, add } = setup();
		const peer = add("Peer");
		add("Sub");
		const first = message("Peer", "Sub", "for the first Sub", Date.now());
		bus.holdUntil("Sub", Date.now(), [first]);
		expect(registry.unregister("Sub")).toBe(true);
		const replacement = add("Sub");
		const second = message("Peer", "Sub", "for the second Sub", Date.now());
		bus.holdUntil("Sub", Date.now(), [second]);
		await advance(FLOOR_MS);
		expect(replacement.got.map(got => got.body)).toEqual([second.body]);
		expect(peer.got.map(got => got.replyTo)).toEqual([first.id]);
	});

	// The same agent killed and reopened from its transcript gets a new registry generation; it is still the agent
	// the messages were held for, as any message to a killed agent reopens it.
	it("delivers them to the same agent reopened after a kill", async () => {
		const advance = steppedClock();
		const { registry, bus } = setup();
		const got: IrcMessage[] = [];
		const killed = registry.register({
			id: "Sub",
			displayName: "Sub",
			kind: "sub",
			session: null,
			status: "aborted",
		});
		const held = message("Peer", "Sub", "a question", Date.now());
		bus.holdUntil("Sub", Date.now(), [held]);
		await advance(1);
		const reopened = registry.reopen("Sub", killed)!;
		expect(reopened.generation).not.toBe(killed.generation);
		const session = {
			deliverIrcMessage: async (message: IrcMessage) => {
				got.push(message);
				return "woken";
			},
		} as unknown as AgentSession;
		expect(registry.attachSession("Sub", session, undefined, reopened)).toBe(true);
		expect(registry.setStatus("Sub", "idle", reopened)).toBe(true);
		await advance(FLOOR_MS);
		expect(got).toEqual([{ ...held, resent: true }]);
	});

	// The control for the next row: the held messages revive a parked recipient, and it gets them.
	it("revives a parked recipient for the held messages", async () => {
		const advance = steppedClock();
		const { registry, bus, inbox, lifecycle } = setup();
		const parked = registry.register({ id: "Sub", displayName: "Sub", kind: "sub", session: null, status: "parked" });
		const { box, session } = inbox();
		lifecycle.revive = async id => {
			registry.attachSession(id, session, undefined, parked);
			registry.setStatus(id, "idle", parked);
			return session;
		};
		const held = message("Peer", "Sub", "a question", Date.now());
		bus.holdUntil("Sub", Date.now(), [held]);
		await advance(FLOOR_MS);
		expect(box.got).toEqual([{ ...held, resent: true }]);
	});

	// If this regresses, an agent that takes the id while the recipient revives answers the recipient's message, and
	// its sender never learns that the agent it wrote to did not.
	it("gives an agent that took the id while the recipient revived none of them, and tells their sender", async () => {
		const advance = steppedClock();
		const { registry, bus, add, lifecycle } = setup();
		const peer = add("Peer");
		registry.register({ id: "Sub", displayName: "Sub", kind: "sub", session: null, status: "parked" });
		let replacement: Inbox | undefined;
		lifecycle.revive = async id => {
			// The recipient is released while it revives, and another agent registers under the freed id.
			expect(registry.unregister(id)).toBe(true);
			replacement = add(id);
			return registry.get(id)!.session as unknown as AgentSession;
		};
		const held = message("Peer", "Sub", "a question for the first Sub", Date.now());
		bus.holdUntil("Sub", Date.now(), [held]);
		await advance(FLOOR_MS);
		expect(replacement?.got).toEqual([]);
		expect(peer.got.map(got => got.replyTo)).toEqual([held.id]);
		expect(peer.got[0]!.body).toContain("another agent took that name");
	});

	it("waits out a cooldown that ends past a timer's range: the timer arms again until the end", async () => {
		const advance = steppedClock();
		const { bus, add } = setup();
		const sub = add("Sub");
		const beyond = 60_000;
		bus.holdUntil("Sub", Date.now() + MAX_TIMER_DELAY_MS + beyond, [message("Peer", "Sub", "a long cooldown", 1)]);
		await advance(MAX_TIMER_DELAY_MS);
		expect(sub.got).toEqual([]);
		await advance(beyond - 1);
		expect(sub.got).toEqual([]);
		await advance(1);
		expect(sub.got.map(got => got.body)).toEqual(["a long cooldown"]);
	});

	// If this regresses, a cooldown that ends past a timer's range (about 24.8 days) has the bus deliver at once, while
	// every model still cools. Real timers: the platform's own timer turns such a delay into 1 ms, which fake timers
	// do not show.
	it("holds through a cooldown that ends past a timer's range on the platform's timer", async () => {
		const { bus, add } = setup();
		const sub = add("Sub");
		const soon = add("Soon");
		bus.holdUntil("Sub", Date.now() + MAX_TIMER_DELAY_MS + 60_000, [message("Peer", "Sub", "a long cooldown", 1)]);
		// The control: a cooldown that already ended is delivered after the bus's one-second floor.
		bus.holdUntil("Soon", Date.now(), [message("Peer", "Soon", "a cooldown that ended", 2)]);
		const deadline = Date.now() + 5_000;
		while (soon.got.length === 0 && Date.now() < deadline) await Bun.sleep(20);
		expect(soon.got).toHaveLength(1);
		expect(sub.got).toEqual([]);
	});

	// If this regresses, the main session's transcript shows a peer message twice: once when it was sent, and again
	// when the bus delivers it after the cooldown.
	it("draws no second card on the main session for a message delivered again", async () => {
		const advance = steppedClock();
		const { bus, add } = setup();
		const main = add(MAIN_AGENT_ID, "main");
		const sub = add("Sub");
		add("Peer");
		expect((await bus.send({ from: "Peer", to: "Sub", body: "a peer's question" })).outcome).toBe("woken");
		expect(main.cards).toHaveLength(1);
		bus.holdUntil("Sub", Date.now(), [sub.got[0]!]);
		await advance(FLOOR_MS);
		expect(sub.got[1]).toMatchObject({ body: "a peer's question", resent: true });
		expect(main.cards).toHaveLength(1);
	});
});
