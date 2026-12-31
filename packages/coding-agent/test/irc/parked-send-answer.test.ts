import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/** Longest a send may hold its sender while a parked recipient is revived. */
const ANSWER_BOUND_MS = 2_000;
/** The answer window these rows give `executeSend`. */
const ANSWER_WITHIN_MS = 50;

interface FakeSession {
	session: AgentSession;
	delivered: IrcMessage[];
}

function fakeSession(): FakeSession {
	const delivered: IrcMessage[] = [];
	const session = {
		isStreaming: true,
		deliverIrcMessage: async (message: IrcMessage) => {
			delivered.push(message);
			return "woken";
		},
		emitIrcRelayObservation: () => {},
	};
	return { session: session as unknown as AgentSession, delivered };
}

/** One turn of the event loop: queued promise work and I/O callbacks run. */
async function tick(): Promise<void> {
	const turned = Promise.withResolvers<void>();
	setImmediate(turned.resolve);
	await turned.promise;
}

async function until(predicate: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await tick();
	}
}

/**
 * `pending`'s value, or "held" if it has not settled within {@link ANSWER_BOUND_MS}. A real timer: the send's own
 * answer window is a real timer too, and the bound must hold on the platform clock.
 */
async function answeredWithinBound<T>(pending: Promise<T>): Promise<T | "held"> {
	const held = Promise.withResolvers<"held">();
	const timer = setTimeout(held.resolve, ANSWER_BOUND_MS, "held");
	try {
		return await Promise.race([pending, held.promise]);
	} finally {
		clearTimeout(timer);
	}
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
	result.content.find(block => block.type === "text")?.text ?? "";

describe("a message to a parked agent", () => {
	let registry: AgentRegistryApi;
	let bus: IrcBusApi;
	let main: FakeSession;
	/** Opens every revive gate a row left closed, so no delivery outlives its row. */
	const gates: Array<() => void> = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registry = AgentRegistry.global();
		bus = IrcBus.global();
		main = fakeSession();
		registry.register({ id: "Main", displayName: "main", kind: "main", session: main.session, status: "running" });
	});
	afterEach(() => {
		for (const open of gates.splice(0)) open();
	});

	/** Registers parked `id` whose revive waits for the returned gate; `fail` makes the revive throw once open. */
	function parkedBehindGate(id: string, fail?: Error) {
		const recipient = fakeSession();
		const gate = Promise.withResolvers<void>();
		gates.push(gate.resolve);
		registry.register({ id, displayName: "task", kind: "sub", session: null, status: "parked" });
		AgentLifecycleManager.global().adopt(id, {
			idleTtlMs: 0,
			revive: async () => {
				await gate.promise;
				if (fail) throw fail;
				return recipient.session;
			},
		});
		return { recipient, open: gate.resolve };
	}

	it("answers its sender while the agent is still being revived, and delivers the message once it is", async () => {
		const { recipient, open } = parkedBehindGate("0-Parked");

		const answer = await answeredWithinBound(
			executeSend({ registry, senderId: "Main" }, { to: "0-Parked", message: "status?" }, ANSWER_WITHIN_MS),
		);
		expect(answer).not.toBe("held");
		if (answer === "held") return;
		expect(answer.isError).toBe(false);
		expect(textOf(answer)).toContain("On its way to 0-Parked");
		expect(textOf(answer)).toContain("was parked and is being revived");
		expect(recipient.delivered).toEqual([]);

		open();
		await until(() => recipient.delivered.length === 1, "the delivery after the revive");
		expect(recipient.delivered[0]).toMatchObject({ from: "Main", to: "0-Parked", body: "status?" });
		await until(() => bus.unansweredSends("Main", 0).every(row => !row.delivering), "the delivery to settle");
		// The late report of a failure would follow the receipts within these turns.
		for (let turn = 0; turn < 5; turn++) await tick();
		// A delivery that ends well tells the sender nothing; the agent's reply follows.
		expect(main.delivered).toEqual([]);
	});

	it("still answers with the outcome when the delivery ends at once", async () => {
		const live = fakeSession();
		registry.register({ id: "0-Live", displayName: "task", kind: "sub", session: live.session, status: "idle" });
		const delivered = await executeSend(
			{ registry, senderId: "Main" },
			{ to: "0-Live", message: "ping" },
			ANSWER_WITHIN_MS,
		);
		expect(textOf(delivered)).toBe("Delivered to 0-Live.");
		expect(delivered.details?.receipts).toEqual([{ to: "0-Live", outcome: "woken" }]);

		const quick = fakeSession();
		registry.register({ id: "0-Quick", displayName: "task", kind: "sub", session: null, status: "parked" });
		AgentLifecycleManager.global().adopt("0-Quick", { idleTtlMs: 0, revive: async () => quick.session });
		const revived = await executeSend(
			{ registry, senderId: "Main" },
			{ to: "0-Quick", message: "wake up" },
			ANSWER_WITHIN_MS,
		);
		expect(textOf(revived)).toBe("Queued for 0-Quick (was parked; revived).");
		expect(revived.details?.receipts).toEqual([{ to: "0-Quick", outcome: "revived" }]);
		expect(quick.delivered.map(message => message.body)).toEqual(["wake up"]);
	});

	it("tells its sender in a message from the agent when the revive fails after the answer", async () => {
		const { recipient, open } = parkedBehindGate("0-Parked", new Error("revive exploded"));

		const answer = await answeredWithinBound(
			executeSend(
				{ registry, senderId: "Main" },
				{ to: "0-Parked", message: "please rerun the suite" },
				ANSWER_WITHIN_MS,
			),
		);
		expect(answer).not.toBe("held");
		if (answer === "held") return;
		expect(textOf(answer)).toContain("On its way to 0-Parked");

		open();
		await until(() => main.delivered.length > 0, "the failure report");
		expect(recipient.delivered).toEqual([]);
		expect(main.delivered).toHaveLength(1);
		expect(main.delivered[0]).toMatchObject({ from: "0-Parked", to: "Main", wakeRelay: true });
		// Not flagged as a broadcast: a direct message's failure may still wake an idle sender.
		expect(main.delivered[0]?.broadcast).toBeUndefined();
		expect(main.delivered[0]?.body).toContain("did not arrive: revive exploded");
		expect(main.delivered[0]?.body).toContain('began: "please rerun the suite"');
		// The failed delivery owes no reply, and the report is no reply of the agent's.
		expect(bus.unansweredSends("Main", 0)).toEqual([]);
		expect(bus.sentSince("0-Parked", "Main", 0)).toBe(false);
	});

	it("leaves an earlier question to the agent unanswered when a later message to it fails after the answer", async () => {
		const live = fakeSession();
		registry.register({ id: "0-X", displayName: "task", kind: "sub", session: live.session, status: "idle" });
		expect((await bus.send({ from: "Main", to: "0-X", body: "which codeword?" })).outcome).toBe("woken");
		// Parked before it answers; its revive for the next message fails once that message is answered as on its way.
		const ref = registry.get("0-X")!;
		registry.detachSession("0-X", ref);
		registry.setStatus("0-X", "parked", ref);
		const gate = Promise.withResolvers<void>();
		gates.push(gate.resolve);
		AgentLifecycleManager.global().adopt("0-X", {
			idleTtlMs: 0,
			revive: async () => {
				await gate.promise;
				throw new Error("revive exploded");
			},
		});

		const answer = await answeredWithinBound(
			executeSend({ registry, senderId: "Main" }, { to: "0-X", message: "and the colour?" }, ANSWER_WITHIN_MS),
		);
		expect(answer).not.toBe("held");
		if (answer === "held") return;
		expect(textOf(answer)).toContain("On its way to 0-X");
		gate.resolve();
		await until(() => main.delivered.length > 0, "the failure report");
		expect(main.delivered[0]).toMatchObject({ from: "0-X", to: "Main", wakeRelay: true });

		// The report neither answers the question the agent got nor counts as a message of the agent's, so the answer
		// of the agent's next turn still reaches its sender.
		expect(bus.unansweredSends("Main", 0)).toEqual([
			{ to: "0-X", sentAt: expect.any(Number), promised: false, ask: "which codeword?" },
		]);
		expect(bus.sentSince("0-X", "Main", 0)).toBe(false);
		expect(bus.lastMessageAt("0-X", "Main")).toBeUndefined();
	});

	it("counts as asked while it is delivered, and drops the row when the delivery fails", async () => {
		const { open } = parkedBehindGate("0-Parked");
		const sending = bus.send({ from: "Main", to: "0-Parked", body: "status?" });
		await tick();
		expect(bus.unansweredSends("Main", 0)).toEqual([
			{ to: "0-Parked", sentAt: expect.any(Number), promised: false, ask: "status?", delivering: true },
		]);
		open();
		expect((await sending).outcome).toBe("revived");
		expect(bus.unansweredSends("Main", 0)).toEqual([
			{ to: "0-Parked", sentAt: expect.any(Number), promised: false, ask: "status?" },
		]);

		const failing = parkedBehindGate("0-Gone", new Error("no transcript"));
		const lost = bus.send({ from: "Main", to: "0-Gone", body: "anyone there?" });
		await tick();
		expect(bus.unansweredSends("Main", 0).map(row => [row.to, row.delivering])).toEqual([
			["0-Parked", undefined],
			["0-Gone", true],
		]);
		failing.open();
		expect((await lost).outcome).toBe("failed");
		expect(bus.unansweredSends("Main", 0).map(row => row.to)).toEqual(["0-Parked"]);
	});
});

describe("a broadcast whose legs outlast the answer", () => {
	let registry: AgentRegistryApi;
	let main: FakeSession;
	/** Opens every gate a row left closed, so no delivery outlives its row. */
	const gates: Array<() => void> = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registry = AgentRegistry.global();
		main = fakeSession();
		registry.register({ id: "Main", displayName: "main", kind: "main", session: main.session, status: "running" });
	});
	afterEach(() => {
		for (const open of gates.splice(0)) open();
	});

	/** Registers `id` running a turn, whose session takes a message in only once the returned gate opens. */
	function runningBehindGate(id: string) {
		const delivered: IrcMessage[] = [];
		const gate = Promise.withResolvers<void>();
		gates.push(gate.resolve);
		const session = {
			isStreaming: true,
			runStartedAt: Date.now(),
			deliverIrcMessage: async (message: IrcMessage) => {
				await gate.promise;
				delivered.push(message);
				return "injected";
			},
			emitIrcRelayObservation: () => {},
		};
		registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session: session as unknown as AgentSession,
			status: "running",
		});
		return { delivered, open: gate.resolve };
	}

	// A broadcast goes only to running peers, so its answer comes before its legs end only while a running peer's
	// session is still taking its leg in. The answer still names the idle peers the broadcast left out. A leg that its
	// recipient's stop refuses afterward is told to the sender in a notice flagged as a broadcast, which starts no turn
	// (a direct message's late notice is not flagged: the revive-failure row above). Control: a leg that arrives tells
	// the sender nothing.
	it.each([false, true])(
		"names the idle peers it left out, and tells of a leg refused later with no turn, stopped: %p",
		async stopped => {
			const slow = runningBehindGate("0-Slow");
			const idle = fakeSession();
			registry.register({ id: "0-Idle", displayName: "task", kind: "sub", session: idle.session, status: "idle" });

			const answer = await answeredWithinBound(
				executeSend({ registry, senderId: "Main" }, { to: "all", message: "news" }, ANSWER_WITHIN_MS),
			);
			expect(answer).not.toBe("held");
			if (answer === "held") return;
			expect(answer.isError).toBe(false);
			expect(textOf(answer)).toBe(
				"Broadcast on its way to 1 peer(s): some deliveries are still in progress. Each recipient whose delivery " +
					"fails tells you so in a message.\nNot sent to 1 idle peer(s), because a broadcast starts no agent: " +
					"0-Idle. To resume one, message it directly.",
			);

			if (stopped) registry.setStatus("0-Slow", "aborted");
			slow.open();
			if (stopped) {
				await until(() => main.delivered.length > 0, "the report of the refused leg");
				expect(main.delivered).toHaveLength(1);
				expect(main.delivered[0]).toMatchObject({ from: "0-Slow", to: "Main", wakeRelay: true, broadcast: true });
				expect(main.delivered[0]?.body).toContain("stopped running before the broadcast reached it");
			} else {
				await until(() => slow.delivered.length === 1, "the slow leg");
				// The late report of a refused leg would follow the receipt within these turns.
				for (let turn = 0; turn < 5; turn++) await tick();
				expect(main.delivered).toEqual([]);
			}
			expect(idle.delivered).toEqual([]);
		},
	);
});
