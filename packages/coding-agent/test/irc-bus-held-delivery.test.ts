/**
 * A subagent whose run ended on a route stop hands the IRC messages it could not answer back to the bus
 * (`IrcBusApi.holdUndelivered`, from `AgentSession`), so it owes them no turn and parks during the cooldown. The bus
 * delivers them to it again, oldest first and once each, reviving it: when the stop's end passes, when a thread
 * clears its model cooldowns, or when a run of the subagent finds a route. A subagent killed or removed meanwhile
 * (its parent's session ended) drops them.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** A recipient session that records each message delivered to it. */
function fakeSession(delivered: IrcMessage[]): AgentSession {
	return {
		isStreaming: false,
		deliverIrcMessage: async (msg: IrcMessage) => {
			delivered.push(msg);
			return "woken";
		},
		emitIrcRelayObservation: () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
}

function message(id: string, to: string, ts: number): IrcMessage {
	return { id, from: "0-Peer", to, body: `peer question ${id}`, ts };
}

async function waitFor(what: string, done: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`${what} did not happen within 5 s`);
		await Bun.sleep(5);
	}
}

describe("IRC bus: messages a subagent's route stop left unanswered", () => {
	let registry: AgentRegistryApi;
	let bus: IrcBus;
	/** What reached each recipient, by agent id, across its revivals. */
	let delivered: Map<string, IrcMessage[]>;
	let revivals: Map<string, number>;

	/** Registers `id` under `parentId`, adopted with a reviver, finished and parked. */
	async function parkedSubagent(id: string, parentId: string): Promise<void> {
		const received: IrcMessage[] = [];
		delivered.set(id, received);
		registry.register({ id, displayName: id, kind: "sub", parentId, session: fakeSession(received) });
		AgentLifecycleManager.global().adopt(id, {
			idleTtlMs: 0,
			revive: async () => {
				revivals.set(id, (revivals.get(id) ?? 0) + 1);
				return fakeSession(received);
			},
		});
		registry.setStatus(id, "idle");
		await AgentLifecycleManager.global().park(id);
		expect(registry.get(id)?.status).toBe("parked");
	}

	const ids = (id: string): string[] => (delivered.get(id) ?? []).map(msg => msg.id);

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registry = AgentRegistry.global();
		bus = IrcBus.global() as IrcBus;
		delivered = new Map();
		revivals = new Map();
		registry.register({ id: "0-Main", displayName: "main", kind: "main", session: fakeSession([]) });
		registry.register({
			id: "0-Peer",
			displayName: "peer",
			kind: "sub",
			parentId: "0-Main",
			session: fakeSession([]),
		});
		await parkedSubagent("0-Sub", "0-Main");
	});

	afterEach(() => {
		IrcBus.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("delivers them again once the stop's end passes, oldest first and once each, reviving the parked subagent", async () => {
		// If this regresses, a subagent that parked with messages its cooling run left unanswered never answers them.
		// The bus's own platform timer is what is under test, so the stop's end is a short real deadline.
		const sentAt = Date.now();
		bus.holdUndelivered(
			"0-Sub",
			[message("m2", "0-Sub", sentAt), message("m3", "0-Sub", sentAt + 1)],
			Date.now() + 50,
		);
		for (let turn = 0; turn < 5; turn++) await Promise.resolve();
		// Nothing goes before the stop's end: the subagent stays parked.
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(true);
		expect(ids("0-Sub")).toEqual([]);
		expect(registry.get("0-Sub")?.status).toBe("parked");

		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Sub"));

		expect(ids("0-Sub")).toEqual(["m2", "m3"]);
		expect(revivals.get("0-Sub")).toBe(1);
		// The peer's question is open again until the subagent answers: its park dropped the mark.
		expect(bus.unansweredSends("0-Peer", 0)).toEqual([{ to: "0-Sub", sentAt: sentAt + 1, promised: false }]);
	});

	it("delivers them when a thread clears its model cooldowns, before the stop's end", async () => {
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub", Date.now())], Date.now() + 60 * 60_000);
		const authStorage = createInMemoryAuthStorage();
		try {
			new ModelRegistry(authStorage).clearSuppressedSelectors();
		} finally {
			authStorage.close();
		}

		await waitFor("the held message's delivery", () => !bus.hasPendingDeliveries("0-Sub"));

		expect(ids("0-Sub")).toEqual(["m2"]);
	});

	it("delivers them when a run of the subagent finds a route, after messages held earlier", async () => {
		const sentAt = Date.now();
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub", sentAt)], Date.now() + 60 * 60_000);
		// A second stop hands back another one: it goes after the first, at the newest stop's end.
		bus.holdUndelivered("0-Sub", [message("m4", "0-Sub", sentAt + 2)], Date.now() + 2 * 60 * 60_000);

		IrcBus.deliverHeld("0-Sub");
		await waitFor("the held messages' delivery", () => !bus.hasPendingDeliveries("0-Sub"));

		expect(ids("0-Sub")).toEqual(["m2", "m4"]);
		// Taken once: a later trigger finds nothing held.
		IrcBus.deliverHeld("0-Sub");
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(false);
		expect(ids("0-Sub")).toEqual(["m2", "m4"]);
	});

	it("delivers them to a subagent whose parent is parked", async () => {
		// The subagent's parent finished and parked during the cooldown; its child still answers the peer.
		await parkedSubagent("0-Child", "0-Sub");

		bus.holdUndelivered("0-Child", [message("m2", "0-Child", Date.now())], Date.now());
		await waitFor("the held message's delivery", () => !bus.hasPendingDeliveries("0-Child"));

		expect(ids("0-Child")).toEqual(["m2"]);
		expect(revivals.get("0-Child")).toBe(1);
		expect(registry.get("0-Sub")?.status).toBe("parked");
	});

	it("drops them when the parent's session ends and releases the subagent: no revival, no timer left", async () => {
		bus.holdUndelivered("0-Sub", [message("m2", "0-Sub", Date.now())], Date.now() + 60 * 60_000);

		await AgentLifecycleManager.global().releaseUnder("0-Main");

		expect(registry.get("0-Sub")).toBeUndefined();
		// Dropped with its timer: nothing is left to deliver.
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(false);
		expect(ids("0-Sub")).toEqual([]);
		expect(revivals.get("0-Sub")).toBeUndefined();
		// Handed back after the release, they are dropped at once.
		bus.holdUndelivered("0-Sub", [message("m3", "0-Sub", Date.now())], Date.now());
		expect(bus.hasPendingDeliveries("0-Sub")).toBe(false);
	});
});
