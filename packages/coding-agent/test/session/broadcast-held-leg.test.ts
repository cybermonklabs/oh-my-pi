/**
 * Held-leg rows for the merge of the broadcast port with the stranded IRC port (local only, not pushed). A running
 * subagent takes a broadcast leg from Main, its run stops on a model cooldown before the next request, and the run hands
 * the leg back to the bus (`IrcBusApi.holdUntil`). The subagent goes idle or parks before the cooldown ends. When the
 * bus delivers the leg again, the broadcast rule wins: an idle subagent keeps it in its conversation with no turn, a
 * parked one is not revived, and Main is told that it was not delivered, in its conversation and with no turn of its
 * own. Controls: a direct message from Main held the same way still starts a turn of the idle subagent, and still goes
 * to the lifecycle gate that revives a parked one.
 */
import { beforeEach, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CoordinationDetails } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { SONNET, turn, useRetryFallbackHarness } from "../helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();
const SUB = "Sub0002";
const NEWS = "Everyone: the build is green.";
/** Past the rows' `retry.maxDelayMs`: the run's next request meets the cooldown and ends on the route stop. */
const COOLDOWN_MS = 2_500;
/** What the bus tells the sender of a held message it could not deliver once the cooldown ended. */
const UNDELIVERED_NOTICE = "could not answer your message while every model it can use was cooling";

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

/** Main: an idle main session on a scripted model, recording what reaches it and each model request it makes. */
function registerMain(): {
	session: AgentSession;
	requested: string[];
	delivered: IrcMessage[];
	notice: Promise<IrcMessage>;
} {
	const registry = AgentRegistry.global();
	const { session, requested } = h.fallback({
		chains: [],
		session: { agentId: MAIN_AGENT_ID, agentKind: "main", agentRegistry: registry },
	});
	registry.register({ id: MAIN_AGENT_ID, displayName: "main", kind: "main", session, status: "idle" });
	const delivered: IrcMessage[] = [];
	const notice = Promise.withResolvers<IrcMessage>();
	const deliver = session.deliverIrcMessage.bind(session);
	vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
		delivered.push(message);
		const outcome = await deliver(message);
		if (message.body.includes(UNDELIVERED_NOTICE)) notice.resolve(message);
		return outcome;
	});
	return { session, requested, delivered, notice: notice.promise };
}

async function quiet(session: AgentSession): Promise<void> {
	for (;;) {
		await session.waitForIdle();
		await setImmediate();
		if (!session.isStreaming && !session.ircWakesPending) return;
	}
}

it.each([
	{ send: "broadcast", then: "idle" },
	{ send: "broadcast", then: "parked" },
	{ send: "direct", then: "idle" },
	{ send: "direct", then: "parked" },
] as const)("a $send message a model cooldown handed back, recipient $then before the cooldown ends", async row => {
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const bus = IrcBus.global();
	const main = registerMain();
	const broadcast = row.send === "broadcast";

	let sent: AgentToolResult<CoordinationDetails> | undefined;
	const parameters = type({ step: "string" });
	const tool: AgentTool<typeof parameters> = {
		name: "step",
		label: "Step",
		description: "Does one step",
		parameters,
		async execute(_id, { step }) {
			// While the subagent runs, its model cools past the bound and Main sends.
			h.registry.suppressSelector(SONNET, Date.now() + COOLDOWN_MS, { cause: "error: overloaded" });
			sent = await executeSend(
				{ registry, senderId: MAIN_AGENT_ID },
				{ to: broadcast ? "all" : SUB, message: NEWS },
			);
			return { content: [{ type: "text", text: `did ${step}` }] };
		},
	};
	const stepCall: ToolCall = { type: "toolCall", id: "one", name: "step", arguments: { step: "one" } };
	const { session, requested } = h.fallback({
		chains: [],
		settings: { "retry.maxDelayMs": 1000 },
		agent: { state: { tools: [tool] } },
		session: {
			toolRegistry: new Map([[tool.name, tool as AgentTool]]),
			agentId: SUB,
			agentKind: "sub",
			agentRegistry: registry,
		},
		respond: { [SONNET]: [{ content: [stepCall] }, { content: ["done"] }] },
	});
	registry.register({ id: SUB, displayName: SUB, kind: "sub", parentId: MAIN_AGENT_ID, session });
	lifecycle.adopt(SUB, { idleTtlMs: 0 });

	const held: IrcMessage[] = [];
	const holdUntil = bus.holdUntil.bind(bus);
	vi.spyOn(bus, "holdUntil").mockImplementation((agentId, untilMs, messages) => {
		if (agentId === SUB) held.push(...messages);
		holdUntil(agentId, untilMs, messages);
	});
	// A revival a delivery would start: refused here, so a parked recipient stays parked either way. The gate also
	// passes each adopted agent with a live session; those keep their session.
	const revivals: string[] = [];
	const ensureLive = lifecycle.ensureLive.bind(lifecycle);
	vi.spyOn(lifecycle, "ensureLive").mockImplementation(async id => {
		if (registry.get(id)?.session) return ensureLive(id);
		revivals.push(id);
		throw new Error("no revival in this row");
	});
	const deliver = session.deliverIrcMessage.bind(session);
	const redelivered = Promise.withResolvers<string>();
	vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
		const outcome = await deliver(message);
		if (message.resent === true) redelivered.resolve(outcome);
		return outcome;
	});

	await turn(session, "Work");
	// The premise: the recipient was running when Main sent, the run stopped on the cooldown before its next request,
	// and the run handed the message back.
	expect(sent?.details?.receipts).toEqual([{ to: SUB, outcome: "injected" }]);
	expect(requested).toEqual([SONNET]);
	expect(held.map(message => ({ body: message.body, broadcast: message.broadcast === true }))).toEqual([
		{ body: NEWS, broadcast },
	]);

	if (row.then === "idle") {
		registry.setStatus(SUB, "idle");
		const outcome = await redelivered.promise;
		await quiet(session);
		expect({
			outcome,
			requests: requested.length,
			revivals,
			kept: session.agent.state.messages.some(
				message =>
					message.role === "custom" &&
					message.customType === "irc:incoming" &&
					JSON.stringify(message.details).includes('"resent":true'),
			),
			notices: main.delivered.length,
		}).toEqual(
			broadcast
				? { outcome: "injected", requests: 1, revivals: [], kept: true, notices: 0 }
				: { outcome: "woken", requests: 2, revivals: [], kept: expect.any(Boolean), notices: 0 },
		);
		return;
	}

	// A park takes only an idle agent (AgentLifecycleManager.park): the subagent finished its run before it parks.
	registry.setStatus(SUB, "idle");
	await lifecycle.park(SUB);
	expect(registry.get(SUB)).toMatchObject({ status: "parked", session: null });
	const notice = await main.notice;
	expect({
		revivals,
		status: registry.get(SUB)?.status,
		requests: requested.length,
		noticeFrom: notice.from,
		reason: notice.body.includes(broadcast ? "a broadcast starts no agent" : "no revival in this row"),
	}).toEqual({
		revivals: broadcast ? [] : [SUB],
		status: "parked",
		requests: 1,
		noticeFrom: SUB,
		reason: true,
	});
	if (!broadcast) return;
	// The notice about a dropped broadcast leg goes into Main's conversation and starts no turn of Main's.
	await quiet(main.session);
	expect({
		mainRequests: main.requested,
		kept: main.session.agent.state.messages.some(
			message =>
				message.role === "custom" &&
				message.customType === "irc:incoming" &&
				JSON.stringify(message.details).includes(UNDELIVERED_NOTICE),
		),
	}).toEqual({ mainRequests: [], kept: true });
});
