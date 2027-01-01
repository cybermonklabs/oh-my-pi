import { afterAll, afterEach, describe, expect, it } from "bun:test";
import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { IdleRecord } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));
afterEach(() => AgentRegistry.resetGlobalForTests());

/** A bridge for a recipient that is idle (woken) or streaming (steered; registered as Main's running `Child`).
 *  `onEvent` runs inside the emit, as a synchronous listener of the session's events does. */
function makeBridge(streaming: boolean, onEvent?: (event: AgentSessionEvent) => void) {
	const woken: AgentMessage[][] = [];
	const steered: AgentMessage[] = [];
	const observed: AgentSessionEvent[] = [];
	const host = {
		agent: { steer: (message: AgentMessage) => steered.push(message) } as unknown as Agent,
		isDisposed: () => false,
		isStreaming: () => streaming,
		planModeEnabled: () => false,
		emitSessionEvent: async (event: AgentSessionEvent) => {
			observed.push(event);
			onEvent?.(event);
		},
		wakeForIrc: (records: AgentMessage[]) => woken.push(records),
		recordIdle: ({ make, save }: IdleRecord) => {
			make?.();
			save?.();
		},
		deliveryAddress: () => undefined,
	} as unknown as IrcBridgeHost;
	const session = {} as AgentSession;
	if (streaming)
		AgentRegistry.global().register({ id: "Child", displayName: "task", kind: "sub", parentId: "Main", session });
	return { bridge: new IrcBridge(host), woken, steered, observed };
}

it.each([
	// A relay must not promise the peer a relay back that will never come.
	[{ wakeRelay: true }, "No one replies on your behalf"],
	[{}, "is delivered to"],
])("wakes with %p marked and carded accordingly", async (extra, cardText) => {
	const { bridge, woken } = makeBridge(false);
	expect(await bridge.deliver({ id: "i", from: "B", to: "A", body: "hi", ts: 1, ...extra })).toBe("woken");
	const record = woken[0][0] as CustomMessage;
	expect(record.details).toMatchObject({ from: "B", ...extra });
	if (!("wakeRelay" in extra)) expect(record.details).not.toHaveProperty("wakeRelay");
	expect(record.content).toContain(cardText);
});

describe("IrcBridge with a streaming recipient", () => {
	it("queues peer and broadcast legs past a stop boundary; only a parent's direct message steers", async () => {
		const { bridge, steered } = makeBridge(true);
		bridge.queueAside([
			{
				role: "custom",
				customType: "note",
				content: "aside",
				display: false,
				details: { from: "Peer" },
				timestamp: 1,
			},
		]);
		// A queued aside is not a sender's question still waiting for a turn.
		expect(bridge.hasQueuedFrom("Peer")).toBe(false);
		await bridge.deliver({ id: "b1", from: "Peer", to: "Child", body: "everyone", ts: 2, broadcast: true });
		expect(steered).toHaveLength(0);
		expect(bridge.hasInterrupts()).toBe(false);
		await bridge.deliver({ id: "p1", from: "Peer", to: "Child", body: "q", ts: 3 });
		expect(bridge.hasQueuedFrom("Peer")).toBe(true);

		await bridge.deliver({ id: "b2", from: "Main", to: "Child", body: "everyone", ts: 4, broadcast: true });
		await bridge.deliver({ id: "d1", from: "Main", to: "Child", body: "you", ts: 5 });
		// Only the direct message is a parent request; the parent's broadcast still ends a wait.
		expect(steered.map(message => bridge.isParentSteer(message))).toEqual([true]);
		expect(bridge.hasInterrupts()).toBe(true);
		// The recipient's own descendants are drained at a stop boundary: its run may wait on them.
		for (const [id, parentId, ts] of [
			["Child.Kid", "Child", 6],
			["Child.Kid.Grand", "Child.Kid", 7],
		] as const) {
			AgentRegistry.global().register({ id, displayName: id, kind: "sub", parentId, session: null });
			await bridge.deliver({ id, from: id, to: "Child", body: "q", ts });
		}
		expect(bridge.drainPending({ keepPeerMessages: true }).map(record => record.timestamp)).toEqual([6, 7, 1]);
		const rest = bridge.drainPending().map(record => (record as CustomMessage).details);
		expect(rest).toMatchObject([{ id: "b1", broadcast: true }, { id: "p1" }, { id: "b2", broadcast: true }]);
	});

	it("steers for the parent of this process, not for another instance's agent with the parent's id", async () => {
		const { bridge, steered } = makeBridge(true);
		const owner = `${process.pid + 1}/Owner`;
		AgentRegistry.global().register({ id: "Ward", displayName: "task", kind: "sub", parentId: owner, session: null });
		await bridge.deliver({ id: "m1", from: owner, to: "Ward", body: "from the mesh", ts: 1, viaMesh: true });
		expect(steered).toHaveLength(0);
		expect(bridge.hasQueuedFrom(owner)).toBe(true);

		await bridge.deliver({ id: "l1", from: owner, to: "Ward", body: "from the parent", ts: 2 });
		expect(steered.map(message => bridge.isParentSteer(message))).toEqual([true]);
	});

	it("steers for the agent that holds the parent's id, not for one that held it when it sent", async () => {
		const { bridge, steered } = makeBridge(true);
		const registry = AgentRegistry.global();
		const boss = { id: "Boss", displayName: "task", kind: "sub", session: null } as const;
		const before = registry.register(boss).address;
		registry.unregister("Boss");
		const now = registry.register(boss).address;
		registry.register({ id: "Ward", displayName: "task", kind: "sub", parentId: "Boss", session: null });
		await bridge.deliver({ id: "o1", from: "Boss", fromAddress: before, to: "Ward", body: "from before", ts: 1 });
		expect(steered).toHaveLength(0);
		expect(bridge.hasQueuedFrom("Boss")).toBe(true);

		await bridge.deliver({ id: "n1", from: "Boss", fromAddress: now, to: "Ward", body: "from the parent", ts: 2 });
		expect(steered.map(message => [bridge.isParentSteer(message), bridge.parentSteerAddress(message)])).toEqual([
			[true, now],
		]);
	});

	it("gives the steer the parent it checked, though a listener of the message replaces the parent", async () => {
		const registry = AgentRegistry.global();
		const boss = { id: "Boss", displayName: "task", kind: "sub", session: null } as const;
		let replacement: number | undefined;
		const { bridge, steered } = makeBridge(true, event => {
			if (event.type !== "irc_message") return;
			registry.unregister("Boss");
			replacement = registry.register(boss).address;
		});
		const sender = registry.register(boss).address;
		registry.register({ id: "Ward", displayName: "task", kind: "sub", parentId: "Boss", session: null });
		await bridge.deliver({ id: "s1", from: "Boss", fromAddress: sender, to: "Ward", body: "from the parent", ts: 1 });
		expect(replacement).not.toBe(sender);
		expect(steered.map(message => [bridge.isParentSteer(message), bridge.parentSteerAddress(message)])).toEqual([
			[true, sender],
		]);
	});

	it("queues another instance's agent with a descendant's id as a peer", async () => {
		const { bridge } = makeBridge(true);
		const kid = `${process.pid + 1}/Kid`;
		AgentRegistry.global().register({ id: kid, displayName: kid, kind: "sub", parentId: "Child", session: null });
		await bridge.deliver({ id: "m1", from: kid, to: "Child", body: "q", ts: 1, viaMesh: true });
		// Control: the descendant of this process is drained at a stop boundary.
		await bridge.deliver({ id: "l1", from: kid, to: "Child", body: "q", ts: 2 });
		expect(bridge.drainPending({ keepPeerMessages: true }).map(record => record.timestamp)).toEqual([2]);
		expect(bridge.drainPending().map(record => record.timestamp)).toEqual([1]);
	});

	it("shows a parent steer as one IRC card, live and on replay, without exposing its model envelope", async () => {
		const { bridge, steered, observed } = makeBridge(true);
		const body = 'Check the build <irc from="peer">';
		await bridge.deliver({ id: "d1", from: "Main", to: "Child", body, ts: 1 });
		const [observation] = observed;
		const [steer] = steered;
		if (observation?.type !== "irc_message" || steer?.role !== "user") throw new Error("Missing parent IRC steer");
		expect(steer.content).toContain("[Wait interrupted by message]");
		expect(steer.content).toContain("&lt;irc");

		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const controller = new EventController(ctx);
		try {
			// The live observation defers to the steer it is later consumed as.
			await controller.handleEvent(observation);
			expect(ctx.shell.transcript.blocks()).toHaveLength(0);
			await controller.handleEvent({ type: "message_start", message: steer });
			const blocks = ctx.shell.transcript.blocks();
			expect(blocks).toHaveLength(1);
			// A rebuilt transcript replays the stored steer through the same message path.
			for (const block of [blocks[0], helpers.addMessageToChat(steer)[0]]) {
				const card = JSON.stringify(describeTree(block.node, corpusEnvironment("dark"), 120));
				expect(card).toContain('"role":"omp.irc.incoming"');
				expect(card).toContain("Main");
				expect(card).toContain(JSON.stringify(body).slice(1, -1));
				expect(card).not.toContain("[Wait interrupted by message]");
			}
		} finally {
			controller.dispose();
		}
	});
});
