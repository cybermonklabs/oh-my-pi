/**
 * A reply `wait` of one conversation of a name waits only on what that conversation is owed (`IrcBus.unansweredSends`
 * with the asking instance). An answer addressed to another conversation of the name does not answer a question that
 * named no asker for this one, and a reply in delivery to another conversation promises this one nothing.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { IrcBus } from "../src/irc/bus";
import { AgentRegistry } from "../src/registry/agent-registry";
import type { AgentSession } from "../src/session/agent-session";
import { createSessionDefaults } from "./helpers/session-defaults";

const releases: Array<() => void> = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(() => {
	for (const release of releases.splice(0)) release();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** A session fake that admits every IRC message while a turn of it runs, since before every message of a row. */
function runningSession(instanceId: string): AgentSession {
	return {
		...createSessionDefaults(),
		instanceId,
		isStreaming: true,
		runStartedAt: 0,
		hasQueuedIrcFrom: () => false,
		deliverIrcMessage: async (_msg: IrcMessage) => "injected",
	} as unknown as AgentSession;
}

function register(id: string, session: AgentSession, kind: "main" | "sub") {
	AgentRegistry.global().register({ id, displayName: id, kind, session, status: "running" });
}

/** `Planner`'s questions owed a reply for the session instance `instance`: [to, promised, reply in delivery]. */
function owedRows(instance: string): Array<[string, boolean, boolean]> {
	return IrcBus.global()
		.unansweredSends("Planner", 0, instance)
		.map(({ to, promised, pendingReply }) => [to, promised, pendingReply === true]);
}

it("leaves a question that named no asker owed to a conversation that another conversation's answer did not reach", async () => {
	const bus = IrcBus.global();
	register("Scout", runningSession("scout"), "sub");
	const a = runningSession("planner-A");
	const b = runningSession("planner-B");
	// No record holds Planner's name as it asks: the question names no asking conversation, stamped or read.
	const question = await bus.send({ from: "Planner", to: "Scout", body: "from someone" });
	register("Planner", b, "main");
	// Scout answers B only.
	const sent = [question, await bus.send({ from: "Scout", to: "Planner", body: "for B", toInstance: b.instanceId })];
	expect(sent.map(receipt => receipt.outcome).filter(outcome => outcome === "failed")).toEqual([]);
	expect({ a: owedRows(a.instanceId), b: owedRows(b.instanceId) }).toEqual({ a: [["Scout", false, false]], b: [] });
});

it("promises a conversation nothing for a reply in delivery to another conversation of its name", async () => {
	const bus = IrcBus.global();
	register("Scout", runningSession("scout"), "sub");
	const a = runningSession("planner-A");
	const b = runningSession("planner-B");
	register("Planner", a, "main");
	const asked = await bus.send({ from: "Planner", to: "Scout", body: "from A", fromInstance: a.instanceId });
	expect(asked.outcome).not.toBe("failed");
	const toB = Promise.withResolvers<void>();
	const toA = Promise.withResolvers<void>();
	releases.push(toB.resolve, toA.resolve);
	bus.trackQueuedSend("Scout", ["Planner"], toB.promise, { toInstances: { Planner: b.instanceId } });
	const forOther = owedRows(a.instanceId);
	bus.trackQueuedSend("Scout", ["Planner"], toA.promise, { toInstances: { Planner: a.instanceId } });
	const forThis = owedRows(a.instanceId);
	expect({ forOther, forThis }).toEqual({ forOther: [["Scout", false, false]], forThis: [["Scout", false, true]] });
});
