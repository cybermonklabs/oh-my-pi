/**
 * A subagent whose run ended on a route stop hands the IRC messages it could not answer back to the bus
 * (`IrcBusApi.holdUndelivered`, from `AgentSession`), so it owes them no turn and parks during the cooldown. The bus
 * delivers them to the same subagent instance again, oldest first and once per message id, reviving it: when the
 * stop's end passes, when a run of the subagent finds a route, or ahead of a fresh send to it. No sender is left
 * without an answer: a stop that names no end, a kill, a close, another agent under the name, or a failed delivery
 * sends the sender an automatic notice instead.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** The route stop's reason the senders' notices quote. */
const STOP = "Every model route is cooling down after a rate limit.";
/** A stop's end far enough away that no test reaches it. */
const later = () => Date.now() + 60 * 60_000;

/** What a fake session does with a delivery after recording it: block on it, or fail it. */
type DeliveryHook = (msg: IrcMessage) => void | Promise<void>;

/**
 * A recipient session that records each message delivered to it, then runs `hook`, and each message the bus has it
 * keep in its transcript while the bus holds it into `kept`.
 */
function fakeSession(delivered: IrcMessage[], hook?: DeliveryHook, kept: IrcMessage[] = []): AgentSession {
	return {
		isStreaming: false,
		deliverIrcMessage: async (msg: IrcMessage) => {
			delivered.push(msg);
			await hook?.(msg);
			return "woken";
		},
		holdIrcMessages: async (messages: readonly IrcMessage[]) => {
			kept.push(...messages);
			return "held";
		},
		emitIrcRelayObservation: () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
}

function message(id: string, to: string, ts = Date.now()): IrcMessage {
	return { id, from: "0-Peer", to, body: `peer question ${id}`, ts };
}

/** Lets queued work run, a macrotask turn at a time, until `done` holds. */
async function waitFor(what: string, done: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`${what} did not happen within 5 s`);
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
	}
}

/** Lets every queued continuation and immediate run once. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 5; turn++) {
		const next = Promise.withResolvers<void>();
		setImmediate(next.resolve);
		await next.promise;
	}
}

describe("IRC bus: messages a subagent's route stop left unanswered", () => {
	let registry: AgentRegistryApi;
	let bus: IrcBus;
	/** What reached each recipient, by agent id, across its revivals. */
	let delivered: Map<string, IrcMessage[]>;
	let revivals: Map<string, number>;
	/** What each recipient's transcript was given to keep while the bus holds it, by agent id. */
	let transcripts: Map<string, IrcMessage[]>;

	/** Registers `id` under `parentId`, adopted with a reviver, finished and parked. */
	async function parkedSubagent(id: string, parentId: string, sessionFile?: string): Promise<void> {
		const received: IrcMessage[] = [];
		const kept: IrcMessage[] = [];
		delivered.set(id, received);
		transcripts.set(id, kept);
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId,
			session: fakeSession(received, undefined, kept),
			sessionFile,
		});
		AgentLifecycleManager.global().adopt(id, {
			idleTtlMs: 0,
			revive: async () => {
				revivals.set(id, (revivals.get(id) ?? 0) + 1);
				return fakeSession(received, undefined, kept);
			},
		});
		registry.setStatus(id, "idle");
		await AgentLifecycleManager.global().park(id);
		expect(registry.get(id)?.status).toBe("parked");
	}

	/** Registers `id` running under `parentId`, its session recording each delivery into the returned list. */
	function liveSubagent(id: string, hook?: DeliveryHook, sessionFile?: string, parentId = "0-Main"): IrcMessage[] {
		const received: IrcMessage[] = [];
		delivered.set(id, received);
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId,
			session: fakeSession(received, hook),
			sessionFile,
		});
		return received;
	}

	const ids = (id: string): string[] => (delivered.get(id) ?? []).map(msg => msg.id);
	/** The automatic notices `0-Peer` got from `from`, by the message each answers. */
	const notices = (from = "0-Sub"): IrcMessage[] =>
		(delivered.get("0-Peer") ?? []).filter(msg => msg.from === from && msg.wakeRelay === true);

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registry = AgentRegistry.global();
		bus = IrcBus.global() as IrcBus;
		delivered = new Map();
		revivals = new Map();
		transcripts = new Map();
		registry.register({ id: "0-Main", displayName: "main", kind: "main", session: fakeSession([]) });
		liveSubagent("0-Peer");
		await parkedSubagent("0-Sub", "0-Main");
	});

	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("delivers them again once the stop's end passes, oldest first, reviving the parked subagent", async () => {
		// If this regresses, a subagent that parked with messages its cooling run left unanswered never answers them,
		// or answers them before its route can serve. The bus's own platform timer is under test, so the stop's end
		// is a short real deadline, and the row reads the clock while it waits.
		const sentAt = Date.now();
		const end = Date.now() + 80;
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub", sentAt), message("m3", "0-Sub", sentAt + 1)], {
			retryAtMs: end,
			reason: STOP,
		});
		await waitFor("half the stop", () => Date.now() >= end - 40);
		// Nothing goes before the stop's end: the subagent stays parked.
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(true);
		expect(ids("0-Sub")).toEqual([]);
		expect(registry.get("0-Sub")?.status).toBe("parked");

		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Sub"));

		expect(Date.now()).toBeGreaterThanOrEqual(end);
		expect(ids("0-Sub")).toEqual(["m2", "m3"]);
		expect(revivals.get("0-Sub")).toBe(1);
		// The peer's question is open again until the subagent answers: its park dropped the mark.
		expect(bus.unansweredSends("0-Peer", 0)).toEqual([{ to: "0-Sub", sentAt: sentAt + 1, promised: false }]);
	});

	it("delivers nothing before the stop's end when a thread clears its model cooldowns", async () => {
		// The trigger that delivered on a cleared cooldown is gone: no production code clears cooldowns, so the
		// stop's end, a run that finds a route, and a fresh send are what deliver.
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub")], { retryAtMs: later(), reason: STOP });
		const authStorage = createInMemoryAuthStorage();
		try {
			new ModelRegistry(authStorage).clearSuppressedSelectors();
		} finally {
			authStorage.close();
		}
		await settle();

		expect(ids("0-Sub")).toEqual([]);
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(true);
	});

	it("delivers them when a run of the subagent finds a route, after messages held earlier, once per id", async () => {
		const sentAt = Date.now();
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub", sentAt)], { retryAtMs: later(), reason: STOP });
		// A second stop hands back the same message and another one: each goes once, in order.
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub", sentAt), message("m4", "0-Sub", sentAt + 2)], {
			retryAtMs: later() + 60_000,
			reason: STOP,
		});

		IrcBus.deliverHeld("0-Sub");
		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Sub"));

		expect(ids("0-Sub")).toEqual(["m2", "m4"]);
		// Taken once: a later trigger finds nothing held.
		IrcBus.deliverHeld("0-Sub");
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(false);
		expect(ids("0-Sub")).toEqual(["m2", "m4"]);
	});

	it("does not take a message again while it is claimed and not sent yet", async () => {
		const entered = Promise.withResolvers<void>();
		const unblock = Promise.withResolvers<void>();
		liveSubagent("0-Live", async msg => {
			if (msg.id !== "m1") return;
			entered.resolve();
			await unblock.promise;
		});
		bus.holdUndelivered("0-Live", [message("m1", "0-Live"), message("m2", "0-Live")], {
			retryAtMs: later(),
			reason: STOP,
		});
		bus.deliverHeld("0-Live");
		await entered.promise;
		// m2 waits behind m1: handed back again meanwhile, it is not taken twice.
		bus.holdUndelivered("0-Live", [message("m2", "0-Live")], { retryAtMs: later(), reason: STOP });
		unblock.resolve();
		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Live"));

		expect(ids("0-Live")).toEqual(["m1", "m2"]);
	});

	it("delivers them to a subagent whose parent is parked", async () => {
		// The subagent's parent finished and parked during the cooldown; its child still answers the peer.
		await parkedSubagent("0-Child", "0-Sub");

		bus.holdUndelivered("0-Child", [message("m2", "0-Child")], { retryAtMs: Date.now(), reason: STOP });
		await waitFor("the held message's delivery", () => !bus.hasPendingDeliveries("0-Child"));

		expect(ids("0-Child")).toEqual(["m2"]);
		expect(revivals.get("0-Child")).toBe(1);
		expect(registry.get("0-Sub")?.status).toBe("parked");
	});

	it("tells the sender at once when the stop names no end, and holds nothing", async () => {
		// If this regresses, a message whose recipient cannot answer it is held with nothing to deliver it, and its
		// sender waits for an answer that never comes.
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub")], { reason: "No model route can serve this agent." });

		expect(bus.hasPendingDeliveries("0-Sub")).toBe(false);
		await waitFor("the notice", () => notices().length > 0);
		const [notice] = notices();
		expect(notice).toMatchObject({ from: "0-Sub", to: "0-Peer", replyTo: "m2", wakeRelay: true });
		expect(notice?.body).toContain("Automatic notice");
		expect(notice?.body).toContain("No model route can serve this agent.");
		expect(ids("0-Sub")).toEqual([]);
		expect(revivals.get("0-Sub")).toBeUndefined();
	});

	it("tells the sender when the subagent is killed before it answered: not delivered, nothing left", async () => {
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub")], { retryAtMs: later(), reason: STOP });

		await AgentLifecycleManager.global().release("0-Sub", undefined, { tombstone: true });

		expect(registry.get("0-Sub")?.status).toBe("aborted");
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(false);
		await waitFor("the notice", () => notices().length > 0);
		expect(notices()).toMatchObject([{ replyTo: "m2", wakeRelay: true }]);
		expect(notices()[0]?.body).toContain("was killed before it answered");
		expect(ids("0-Sub")).toEqual([]);
		expect(revivals.get("0-Sub")).toBeUndefined();
		// Handed back after the kill, a message is dropped at once, and its sender told.
		bus.holdUndelivered("0-Sub", [message("m3", "0-Sub")], { retryAtMs: Date.now(), reason: STOP });
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(false);
		await waitFor("the second notice", () => notices().length > 1);
		expect(notices()[1]).toMatchObject({ replyTo: "m3" });
	});

	it("tells the sender when the parent's session ends and releases the subagent: no revival, no timer left", async () => {
		registry.register({
			id: "0-Lead",
			displayName: "lead",
			kind: "sub",
			parentId: "0-Main",
			session: fakeSession([]),
		});
		await parkedSubagent("0-Worker", "0-Lead");
		bus.holdUndelivered("0-Worker", [message("m2", "0-Worker")], { retryAtMs: later(), reason: STOP });

		await AgentLifecycleManager.global().releaseUnder("0-Lead");

		expect(registry.get("0-Worker")).toBeUndefined();
		// Kept aside with no timer: nothing is pending, nothing revives.
		expect(bus.hasPendingDeliveries("0-Worker")).toBe(false);
		await waitFor("the notice", () => notices("0-Worker").length > 0);
		expect(notices("0-Worker")).toMatchObject([{ replyTo: "m2", wakeRelay: true }]);
		expect(notices("0-Worker")[0]?.body).toContain("was closed before it answered");
		expect(ids("0-Worker")).toEqual([]);
		expect(revivals.get("0-Worker")).toBeUndefined();
		// Handed back after the release, a message is dropped at once, and its sender told.
		bus.holdUndelivered("0-Worker", [message("m3", "0-Worker")], { retryAtMs: Date.now(), reason: STOP });
		expect(bus.hasPendingDeliveries("0-Worker")).toBe(false);
		await waitFor("the second notice", () => notices("0-Worker").length > 1);
		expect(notices("0-Worker")[1]).toMatchObject({ replyTo: "m3" });
	});

	it("delivers them to the subagent reopened on the same journal, at once when the stop has ended", async () => {
		// A parent's reopen registers its child again from the child's journal: the same agent, a new registration.
		const journal = "/sessions/tree/0-Worker.jsonl";
		const end = Date.now() + 20;
		liveSubagent("0-Worker", undefined, journal);
		bus.holdUndelivered("0-Worker", [message("m2", "0-Worker")], { retryAtMs: end, reason: STOP });
		registry.unregister("0-Worker");
		await waitFor("the notice", () => notices("0-Worker").length > 0);
		// Real time: the stop must end while the subagent is gone, which the removed one's held messages ignore.
		await waitFor("the stop's end", () => Date.now() > end);
		expect(bus.hasPendingDeliveries("0-Worker")).toBe(false);

		const reopened = liveSubagent("0-Worker", undefined, journal);
		await waitFor("the held message's delivery", () => reopened.length > 0);

		expect(reopened.map(msg => msg.id)).toEqual(["m2"]);
		expect(notices("0-Worker")).toHaveLength(1);
	});

	it("never delivers them to another agent registered under the name after the subagent was closed", async () => {
		const end = Date.now() + 20;
		liveSubagent("0-Worker", undefined, "/sessions/tree/0-Worker.jsonl");
		bus.holdUndelivered("0-Worker", [message("m2", "0-Worker")], { retryAtMs: end, reason: STOP });
		registry.unregister("0-Worker");
		await waitFor("the notice", () => notices("0-Worker").length > 0);
		// The stop has ended: a message bound to the agent that registers next would go out to it at once.
		await waitFor("the stop's end", () => Date.now() > end);

		const other = liveSubagent("0-Worker", undefined, "/sessions/other/0-Worker.jsonl");
		bus.deliverHeld("0-Worker");
		await settle();
		expect(other).toEqual([]);
		// Kept for nobody now: the same journal registered later gets nothing either.
		registry.unregister("0-Worker");
		const sameJournalLater = liveSubagent("0-Worker", undefined, "/sessions/tree/0-Worker.jsonl");
		await settle();

		expect(sameJournalLater).toEqual([]);
		expect(bus.hasPendingDeliveries("0-Worker")).toBe(false);
		// Its sender was told once, at the close.
		expect(notices("0-Worker")).toHaveLength(1);
	});

	it("never delivers them to another conversation attached to the subagent on another journal", async () => {
		liveSubagent("0-Live", undefined, "/sessions/tree/0-Live.jsonl");
		bus.holdUndelivered("0-Live", [message("m2", "0-Live")], { retryAtMs: later(), reason: STOP });
		const replacement: IrcMessage[] = [];
		expect(registry.attachSession("0-Live", fakeSession(replacement), "/different/journal.jsonl")).toBe(true);

		bus.deliverHeld("0-Live");
		await waitFor("the notice", () => notices("0-Live").length > 0);
		await waitFor("the held messages' end", () => !bus.hasPendingDeliveries("0-Live"));

		expect(replacement).toEqual([]);
		expect(notices("0-Live")).toMatchObject([{ replyTo: "m2" }]);
		expect(notices("0-Live")[0]?.body).toContain("now runs another conversation");
	});

	it("drops what the earlier conversation left held when the new conversation's stop hands back its own", async () => {
		liveSubagent("0-Live", undefined, "/sessions/tree/0-Live.jsonl");
		bus.holdUndelivered("0-Live", [message("m2", "0-Live")], { retryAtMs: later(), reason: STOP });
		const replacement: IrcMessage[] = [];
		registry.attachSession("0-Live", fakeSession(replacement), "/different/journal.jsonl");

		bus.holdUndelivered("0-Live", [message("m3", "0-Live")], { retryAtMs: later(), reason: STOP });
		// Told at the new stop, before anything goes out.
		await waitFor("the notice", () => notices("0-Live").length > 0);
		bus.deliverHeld("0-Live");
		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Live"));

		expect(replacement.map(msg => msg.id)).toEqual(["m3"]);
		expect(notices("0-Live")).toMatchObject([{ replyTo: "m2" }]);
		expect(notices("0-Live")[0]?.body).toContain("now runs another conversation");
	});

	it("tells the sender at once when another agent registers under the name while messages are held", async () => {
		liveSubagent("0-Live", undefined, "/sessions/tree/0-Live.jsonl");
		bus.holdUndelivered("0-Live", [message("m2", "0-Live")], { retryAtMs: later(), reason: STOP });

		const replacement = liveSubagent("0-Live", undefined, "/sessions/other/0-Live.jsonl");

		// Dropped at the registration, not at the stop's end.
		expect(bus.hasPendingDeliveries("0-Live")).toBe(false);
		await waitFor("the notice", () => notices("0-Live").length > 0);
		expect(notices("0-Live")).toMatchObject([{ replyTo: "m2" }]);
		expect(notices("0-Live")[0]?.body).toContain("now runs another conversation");
		bus.deliverHeld("0-Live");
		await settle();
		expect(replacement).toEqual([]);
	});

	it("drops the held messages of an earlier conversation ahead of a fresh send, which goes to the new one", async () => {
		liveSubagent("0-Live", undefined, "/sessions/tree/0-Live.jsonl");
		bus.holdUndelivered("0-Live", [message("m2", "0-Live")], { retryAtMs: later(), reason: STOP });
		const replacement: IrcMessage[] = [];
		registry.attachSession("0-Live", fakeSession(replacement), "/different/journal.jsonl");
		// Between turns: a fresh send to the new conversation must not join the earlier one's held messages.
		registry.setStatus("0-Live", "idle");

		const receipt = await bus.send({ from: "0-Peer", to: "0-Live", body: "fresh question" });

		expect(receipt.outcome).toBe("woken");
		expect(replacement.map(msg => msg.body)).toEqual(["fresh question"]);
		await waitFor("the notice", () => notices("0-Live").length > 0);
		expect(notices("0-Live")).toMatchObject([{ replyTo: "m2" }]);
	});

	it("sends nothing to a replacement registered under the name while the held messages go out", async () => {
		const entered = Promise.withResolvers<void>();
		const unblock = Promise.withResolvers<void>();
		liveSubagent("0-Live", async msg => {
			if (msg.id !== "old-1") return;
			entered.resolve();
			await unblock.promise;
		});
		bus.holdUndelivered("0-Live", [message("old-1", "0-Live"), message("old-2", "0-Live")], {
			retryAtMs: later(),
			reason: STOP,
		});
		bus.deliverHeld("0-Live");
		await entered.promise;
		registry.unregister("0-Live");
		const replacement = liveSubagent("0-Live");
		unblock.resolve();
		await waitFor("the held messages' end", () => !bus.hasPendingDeliveries("0-Live"));

		expect(replacement).toEqual([]);
		// old-1 reached the subagent before it went; old-2 did not, and its sender is told.
		await waitFor("the notice", () => notices("0-Live").length > 0);
		expect(notices("0-Live").map(notice => notice.replyTo)).toEqual(["old-2"]);
	});

	it("holds a fresh send to a parked subagent behind its held messages, and says so", async () => {
		// If this regresses, a fresh send reaches the subagent ahead of the messages held before it, which then
		// arrive out of order, or the sender is told it was delivered while it waits for the stop's end.
		const end = later();
		bus.holdUndelivered("0-Sub", [message("old", "0-Sub"), message("middle", "0-Sub")], {
			retryAtMs: end,
			reason: STOP,
		});

		const receipt = await bus.send({ from: "0-Peer", to: "0-Sub", body: "peer question new" });

		expect(receipt).toEqual({ to: "0-Sub", outcome: "held", heldUntil: end });
		expect(ids("0-Sub")).toEqual([]);
		// Revived only for its transcript to keep the send before the receipt says held: nothing was delivered to it.
		expect(revivals.get("0-Sub")).toBe(1);
		expect((transcripts.get("0-Sub") ?? []).map(msg => msg.body)).toEqual(["peer question new"]);
		bus.deliverHeld("0-Sub");
		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Sub"));
		expect((delivered.get("0-Sub") ?? []).map(msg => msg.body)).toEqual([
			"peer question old",
			"peer question middle",
			"peer question new",
		]);
		expect(revivals.get("0-Sub")).toBe(1);
	});

	it("sends a fresh message after the held batch that is going out", async () => {
		const entered = Promise.withResolvers<void>();
		const unblock = Promise.withResolvers<void>();
		const received = liveSubagent("0-Live", async msg => {
			if (msg.id !== "old") return;
			entered.resolve();
			await unblock.promise;
		});
		bus.holdUndelivered("0-Live", [message("old", "0-Live"), message("middle", "0-Live")], {
			retryAtMs: later(),
			reason: STOP,
		});
		bus.deliverHeld("0-Live");
		await entered.promise;
		const direct = bus.send({ from: "0-Peer", to: "0-Live", body: "peer question new" });
		await settle();
		unblock.resolve();

		expect((await direct).outcome).toBe("woken");
		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Live"));
		expect(received.map(msg => msg.body)).toEqual(["peer question old", "peer question middle", "peer question new"]);
	});

	it("serializes held batches and takes each batch once, however many triggers", async () => {
		const entered = Promise.withResolvers<void>();
		const unblock = Promise.withResolvers<void>();
		liveSubagent("0-Live", async msg => {
			if (msg.id !== "old") return;
			entered.resolve();
			await unblock.promise;
		});
		bus.holdUndelivered("0-Live", [message("old", "0-Live"), message("middle", "0-Live")], {
			retryAtMs: later(),
			reason: STOP,
		});
		bus.deliverHeld("0-Live");
		await entered.promise;
		bus.holdUndelivered("0-Live", [message("new", "0-Live")], { retryAtMs: later(), reason: STOP });
		bus.deliverHeld("0-Live");
		bus.deliverHeld("0-Live");
		await settle();
		const beforeUnblock = ids("0-Live");
		unblock.resolve();
		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Live"));

		expect(beforeUnblock).toEqual(["old"]);
		expect(ids("0-Live")).toEqual(["old", "middle", "new"]);
	});

	it("joins a single revival when an ended stop's delivery races an ordinary send", async () => {
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const received: string[] = [];
		let revives = 0;
		liveSubagent("0-Racer");
		AgentLifecycleManager.global().adopt("0-Racer", {
			idleTtlMs: 0,
			revive: async () => {
				revives++;
				started.resolve();
				await gate.promise;
				return fakeSession([], msg => {
					received.push(msg.body);
				});
			},
		});
		registry.setStatus("0-Racer", "idle");
		await AgentLifecycleManager.global().park("0-Racer");
		bus.holdUndelivered("0-Racer", [message("old", "0-Racer")], { retryAtMs: Date.now() - 1, reason: STOP });
		await started.promise;
		const racingSend = bus.send({ from: "0-Peer", to: "0-Racer", body: "new" });
		bus.deliverHeld("0-Racer");
		gate.resolve();

		expect((await racingSend).outcome).toBe("revived");
		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Racer"));
		expect(revives).toBe(1);
		expect(received).toEqual(["peer question old", "new"]);
	});

	it("tells the sender when a held message cannot be delivered again", async () => {
		liveSubagent("0-Live", () => {
			throw new Error("The session is shutting down.");
		});
		bus.holdUndelivered("0-Live", [message("m2", "0-Live")], { retryAtMs: later(), reason: STOP });

		bus.deliverHeld("0-Live");
		await waitFor("the notice", () => notices("0-Live").length > 0);

		expect(notices("0-Live")).toMatchObject([{ replyTo: "m2", wakeRelay: true }]);
		expect(notices("0-Live")[0]?.body).toContain("The session is shutting down.");
	});

	it("lists a held question as unanswered with its stop's end, though a relay answered it and the subagent parked", async () => {
		// If this regresses, the sender's wait reads the stopped run's relay, or the park, as the end of the
		// question and gives up on an answer that is still coming.
		const end = later();
		const received = liveSubagent("0-Asked");
		AgentLifecycleManager.global().adopt("0-Asked", { idleTtlMs: 0, revive: async () => fakeSession(received) });
		expect((await bus.send({ from: "0-Peer", to: "0-Asked", body: "which codeword?" })).outcome).toBe("woken");
		const [question] = received;
		if (!question) throw new Error("the question did not reach the subagent");
		await bus.send({ from: "0-Asked", to: "0-Peer", body: "Stopped: rate limited.", wakeRelay: true });
		// Control: the relay reads as the answer.
		expect(bus.unansweredSends("0-Peer", 0)).toEqual([]);

		bus.holdUndelivered("0-Asked", [question], { retryAtMs: end, reason: STOP });

		expect(bus.unansweredSends("0-Peer", 0)).toEqual([
			{ to: "0-Asked", sentAt: question.ts, promised: false, heldUntil: end },
		]);
		registry.setStatus("0-Asked", "idle");
		await AgentLifecycleManager.global().park("0-Asked");
		expect(registry.get("0-Asked")?.status).toBe("parked");
		expect(bus.unansweredSends("0-Peer", 0)).toEqual([
			{ to: "0-Asked", sentAt: question.ts, promised: false, heldUntil: end },
		]);
		// Asked before the window the caller reads: not this run's question.
		expect(bus.unansweredSends("0-Peer", question.ts + 1)).toEqual([]);
	});
	it("keeps the last question outstanding while its replay is inside revival", async () => {
		// If this regresses, the sender's `wait` returns at once while the recipient revives to answer: the question is
		// in no held batch and the marks forgot it when the recipient parked.
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const original = liveSubagent("0-Replay");
		expect((await bus.send({ from: "0-Peer", to: "0-Replay", body: "question" })).outcome).toBe("woken");
		const [question] = original;
		if (!question) throw new Error("missing initial delivery");
		await bus.send({ from: "0-Replay", to: "0-Peer", body: "route stop", wakeRelay: true });
		expect(bus.unansweredSends("0-Peer", 0)).toHaveLength(0);
		AgentLifecycleManager.global().adopt("0-Replay", {
			idleTtlMs: 0,
			revive: async () => {
				started.resolve();
				await gate.promise;
				return fakeSession(original);
			},
		});
		registry.setStatus("0-Replay", "idle");
		await AgentLifecycleManager.global().park("0-Replay");
		bus.holdUndelivered("0-Replay", [question], { retryAtMs: later(), reason: STOP });
		expect(bus.unansweredSends("0-Peer", 0)).toMatchObject([{ to: "0-Replay" }]);
		bus.deliverHeld("0-Replay");
		await started.promise;
		const midway = bus.unansweredSends("0-Peer", 0);
		gate.resolve();
		await waitFor("replay complete", () => !bus.hasPendingDeliveries("0-Replay"));
		expect(original.map(msg => msg.id)).toEqual([question.id, question.id]);
		expect(midway).toMatchObject([{ to: "0-Replay" }]);
	});

	it("does not put a failed replay into the replacement's inbox", async () => {
		// If this regresses, a message held for the old conversation reaches the agent now registered under its name.
		const entered = Promise.withResolvers<void>();
		const fail = Promise.withResolvers<void>();
		liveSubagent("0-Switch", async () => {
			entered.resolve();
			await fail.promise;
			throw new Error("old conversation shut down before accepting");
		});
		bus.holdUndelivered("0-Switch", [message("from-old", "0-Switch")], { retryAtMs: later(), reason: STOP });
		bus.deliverHeld("0-Switch");
		await entered.promise;
		registry.unregister("0-Switch");
		const replacement = liveSubagent("0-Switch");
		fail.resolve();
		await waitFor("failed replay notice", () => notices("0-Switch").some(note => note.replyTo === "from-old"));
		const before = bus.unreadCount("0-Switch");
		const pickedUp = bus.take("0-Switch");
		expect(replacement).toHaveLength(0);
		expect({ before, pickedUp }).toEqual({ before: 0, pickedUp: undefined });
	});

	for (const toInstance of ["sub-instance-now", "sub-instance-before"]) {
		const which = toInstance === "sub-instance-now" ? "the conversation it runs" : "a conversation it no longer runs";
		it(`holds a fresh send to a subagent its route stopped only when the send is addressed to ${which}`, async () => {
			// If this regresses, a send addressed to a conversation the name no longer runs is held for the one it runs,
			// and its sender reads `held` for a message that conversation never asked for.
			const current = toInstance === "sub-instance-now";
			const received: IrcMessage[] = [];
			const kept: IrcMessage[] = [];
			registry.register({
				id: "0-Held",
				displayName: "0-Held",
				kind: "sub",
				parentId: "0-Main",
				session: {
					instanceId: "sub-instance-now",
					isStreaming: false,
					// Delivery refuses a message addressed to another session instance, as a session does.
					deliverIrcMessage: async (msg: IrcMessage) => {
						if (msg.toInstance !== undefined && msg.toInstance !== "sub-instance-now") return "refused";
						received.push(msg);
						return "woken";
					},
					holdIrcMessages: async (messages: readonly IrcMessage[]) => {
						kept.push(...messages);
						return "held";
					},
					emitIrcRelayObservation: () => {},
					dispose: async () => {},
				} as unknown as AgentSession,
			});
			registry.setStatus("0-Held", "idle");
			bus.holdUndelivered("0-Held", [message("m1", "0-Held")], { retryAtMs: later(), reason: STOP });
			expect(bus.hasPendingDeliveries("0-Held")).toBe(true);
			const receipt = await bus.send({ from: "0-Peer", to: "0-Held", toInstance, body: "fresh question" });
			expect(receipt.outcome, JSON.stringify(receipt)).toBe(current ? "held" : "failed");
			expect(kept.map(msg => msg.body)).toEqual(current ? ["fresh question"] : []);
			expect(received).toEqual([]);
			// What the bus held before is still held for the conversation it runs.
			expect(bus.hasPendingDeliveries("0-Held")).toBe(true);
		});
	}
});
