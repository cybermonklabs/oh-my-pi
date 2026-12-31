/**
 * A subagent's run that a model cooldown stops before any request hands the IRC messages no request answered back to
 * the IRC bus (`IrcBusApi.holdUntil`), which delivers them again once the cooldown ends. These rows run a subagent
 * session against scripted models and read what it hands back; the bus's delivery has rows of its own
 * (test/irc/bus-hold.test.ts), and the whole path one in test/task/subagent-irc-after-cooldown.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage, IrcSessionDelivery } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { MINI, SONNET, turn, useRetryFallbackHarness } from "../helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();
const SUB = "Sub0002";
const PEER = "Sub0001";
const HOUR = 60 * 60_000;
/** Past the harness's `retry.maxDelayMs`: a run that meets it ends on the route stop. */
const TEN_MINUTES = 10 * 60_000;

/** What the session handed the bus, one entry per call. */
let held: Array<{ agentId: string; untilMs: number; messages: IrcMessage[] }>;
/** Settles at the session's first hand-back. */
let handedBack: PromiseWithResolvers<void>;

beforeEach(() => {
	held = [];
	handedBack = Promise.withResolvers<void>();
	// The process bus, with its hand-back recorded instead of timed.
	const bus = new IrcBus();
	Object.assign(bus, {
		holdUntil: (agentId: string, untilMs: number, messages: readonly IrcMessage[]) => {
			held.push({ agentId, untilMs, messages: [...messages] });
			handedBack.resolve();
		},
	});
	IrcBus.installGlobal(bus);
	// The subagent and its peer, both the main agent's children: a message from `Main` is a parent's.
	for (const id of [PEER, SUB]) {
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			status: "running",
		});
	}
});

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

const heldIds = () => held.flatMap(entry => entry.messages.map(message => message.id));

/** A subagent session whose models cool past the bound until `retryAtMs`. */
function cooledSubagent(retryAtMs: number) {
	const run = h.fallback({
		chains: [MINI],
		settings: { "retry.maxDelayMs": 1000 },
		session: { agentId: SUB, agentKind: "sub" },
	});
	h.registry.suppressSelector(SONNET, retryAtMs + HOUR, { cause: "error: overloaded" });
	h.registry.suppressSelector(MINI, retryAtMs, { cause: "error: overloaded" });
	return run;
}

describe("a subagent's run that a model cooldown stops", () => {
	// The control: the idle delivery window's own wake turn takes the message and stops.
	it("hands back a peer's message its wake turn took", async () => {
		const retryAtMs = Date.now() + 5_000;
		const { session, requested } = cooledSubagent(retryAtMs);
		const peerMessage: IrcMessage = { id: "peer-1", from: PEER, to: SUB, body: "A peer's question", ts: Date.now() };
		expect(await session.deliverIrcMessage(peerMessage)).toBe("woken");
		await handedBack.promise;
		await session.waitForIdle();
		expect(requested).toEqual([]);
		expect(held[0]).toMatchObject({ agentId: SUB, untilMs: retryAtMs, messages: [peerMessage] });
	});

	// If this regresses, a peer's message that a prompt typed into the subagent took in during the idle delivery
	// window is in no stopped run's messages: nothing hands it back, and no one answers it after the cooldown.
	it("hands back a peer's message that a prompt took in during the idle delivery window", async () => {
		const retryAtMs = Date.now() + 5_000;
		const { session, requested } = cooledSubagent(retryAtMs);
		const peerMessage: IrcMessage = { id: "peer-1", from: PEER, to: SUB, body: "A peer's question", ts: Date.now() };
		expect(await session.deliverIrcMessage(peerMessage)).toBe("woken");
		// Inside the one-second window: the prompt takes the message along into its run, which the route stops.
		await turn(session, "A note typed into the subagent");
		expect(requested).toEqual([]);
		expect(heldIds()).toEqual(["peer-1"]);
		expect(held[0]).toMatchObject({ agentId: SUB, untilMs: retryAtMs, messages: [peerMessage] });
	});

	// If this regresses, a parent's message that reached the running subagent as a steer goes back under a new id (or
	// not at all), so a notice that nobody answered it names a message the parent never sent.
	it("hands back a parent's message that reached it as a steer, under the id the parent sent", async () => {
		const parentMessage: IrcMessage = {
			id: "parent-1",
			from: MAIN_AGENT_ID,
			to: SUB,
			body: "Check the build",
			ts: Date.now() - 1_000,
		};
		let untilMs = 0;
		const box: { session?: { deliverIrcMessage(message: IrcMessage): Promise<IrcSessionDelivery> } } = {};
		const parameters = type({ step: "string" });
		const tool: AgentTool<typeof parameters> = {
			name: "step",
			label: "Step",
			description: "Does one step",
			parameters,
			async execute(_id, { step }) {
				// While the subagent runs, the model cools past the bound and its parent writes to it.
				untilMs = h.registry.suppressSelector(SONNET, Date.now() + TEN_MINUTES, { cause: "rate limit" }).untilMs;
				expect(await box.session!.deliverIrcMessage(parentMessage)).toBe("injected");
				return { content: [{ type: "text", text: `did ${step}` }] };
			},
		};
		const stepCall: ToolCall = { type: "toolCall", id: "one", name: "step", arguments: { step: "one" } };
		const { session, requested } = h.fallback({
			chains: [],
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: new Map([[tool.name, tool as AgentTool]]), agentId: SUB, agentKind: "sub" },
			respond: { [SONNET]: [{ content: [stepCall] }, { content: ["done"] }] },
		});
		box.session = session;
		await turn(session, "Work");
		expect(requested).toEqual([SONNET]);
		expect(new Set(heldIds())).toEqual(new Set(["parent-1"]));
		expect(held[0]).toMatchObject({
			agentId: SUB,
			untilMs,
			messages: [{ id: "parent-1", from: MAIN_AGENT_ID, body: "Check the build", ts: parentMessage.ts }],
		});
	});
});
