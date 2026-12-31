/**
 * Producer contract: when a session_stop hook schedules a hidden continuation turn, the
 * extension agent_end for that intermediate settle sets willContinue so subscribers (Warp)
 * do not emit a terminal stop before the continuation runs. A run that ends with no reply runs
 * the hooks too, so a subscriber can tell it from an answered one, but nothing they answer restarts it.
 */
import { expect, it, spyOn } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { SessionStopEventResult } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({ openai: "openai-test-key" });

it("marks extension agent_end willContinue when session_stop schedules a hidden turn", async () => {
	const agentEnds: Array<boolean | undefined> = [];
	let sessionStopCalls = 0;
	// Partial ExtensionRunner double: only the surfaces on the session_stop continuation path.
	const extensionRunner = {
		emit: async (event: { type: string; willContinue?: boolean }) => {
			if (event.type === "agent_end") agentEnds.push(event.willContinue);
		},
		emitBeforeAgentStart: async () => undefined,
		hasHandlers: (eventType: string) => eventType === "session_stop",
		// Only the first settle schedules a continuation; later settles are terminal.
		emitSessionStop: async () =>
			++sessionStopCalls === 1 ? { continue: true, additionalContext: "hook says continue" } : undefined,
	} as unknown as ExtensionRunner;
	const { session, mock } = h.create({
		model: getBundledModel("openai", "gpt-5")!,
		mock: {
			responses: [
				{ content: ["first settle"], stopReason: "stop" },
				{ content: ["after session_stop continuation"], stopReason: "stop" },
			],
		},
		settings: { "compaction.enabled": false, "retry.enabled": false },
		defaultRole: true,
		extensionRunner,
	});

	await session.prompt("Trigger session_stop continuation");
	await session.waitForIdle();

	expect(sessionStopCalls).toBe(2);
	expect(mock.calls).toHaveLength(2);
	expect(agentEnds).toHaveLength(2);
	expect(agentEnds[0]).toBe(true);
	expect(agentEnds[1]).toBeFalsy();
	expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});

it("runs the continuation, and ends once, when a card is withdrawn from the continuation's prompt", async () => {
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const agentEnds: boolean[] = [];
	let starts = 0;
	let stops = 0;
	const extensionRunner = {
		emit: async (event: { type: string; willContinue?: boolean }) => {
			if (event.type === "agent_end") agentEnds.push(event.willContinue === true);
		},
		emitBeforeAgentStart: async () => {
			if (++starts !== 2) return undefined;
			preparing.resolve();
			await release.promise;
			return undefined;
		},
		hasHandlers: (eventType: string) => eventType === "session_stop",
		emitSessionStop: async () => {
			if (++stops > 1) return undefined;
			await session.sendCustomMessage(
				{ customType: "bridge-card", content: "withdrawn", display: true, tag: "bridge-msg-1" },
				{ deliverAs: "nextTurn" },
			);
			return { continue: true, additionalContext: "hook says continue" };
		},
	} as unknown as ExtensionRunner;
	const { session, mock } = h.create({
		model: getBundledModel("openai", "gpt-5")!,
		mock: { responses: [{ content: ["first settle"] }, { content: ["continued"] }] },
		settings: { "compaction.enabled": false, "retry.enabled": false },
		defaultRole: true,
		extensionRunner,
	});

	const running = session.prompt("Trigger session_stop continuation");
	await preparing.promise;
	const { withdrawn } = session.withdrawQueued(["bridge-msg-1"]);
	release.resolve();
	await running;
	await session.waitForIdle();

	expect(withdrawn).toHaveLength(1);
	expect(mock.calls).toHaveLength(2);
	expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("hook says continue");
	expect(agentEnds).toEqual([true, false]);
});

it.each<{ name: string; answer: SessionStopEventResult | undefined }>([
	{ name: "nothing", answer: undefined },
	{ name: "a continuation", answer: { continue: true, additionalContext: "HOOK_CONTEXT" } },
	{ name: "a block", answer: { decision: "block", reason: "HOOK_CONTEXT" } },
])(
	"runs every session_stop handler once when a run ends with no reply, and drops the answer: $name",
	async ({ answer }) => {
		const events: string[] = [];
		const sessionManager = SessionManager.inMemory(h.dir.path());
		const extensionRunner = await h.extensions(pi => {
			pi.on("session_stop", event => {
				const noReply = event.last_assistant_message === undefined;
				events.push(noReply ? "stop with no reply" : "stop after a reply");
				return noReply ? answer : undefined;
			});
			pi.on("session_stop", () => {
				events.push("later handler");
			});
			pi.on("agent_end", event => {
				events.push(event.willContinue ? "loop end" : "run end");
			});
		}, sessionManager);
		const { session, agent, mock } = h.create({
			model: getBundledModel("openai", "gpt-5")!,
			settings: { "compaction.enabled": false, "retry.enabled": false },
			defaultRole: true,
			sessionManager,
			extensionRunner,
		});
		const answered = ["stop after a reply", "later handler", "run end"];
		await session.prompt("one");
		await session.waitForIdle();
		const lift = agent.addBeforeModelCall(() => ({ stop: true, reason: "Stopped before the first request." }));
		await session.prompt("two");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(events).toEqual([...answered, "stop with no reply", "later handler", "run end"]);

		lift();
		await session.prompt("three");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]?.context.messages)).not.toContain("HOOK_CONTEXT");
		expect(events.slice(6)).toEqual(answered);
	},
);

it("runs session_stop and its continuation at a normal end while a handoff speculation still runs", async () => {
	let sessionStopCalls = 0;
	const extensionRunner = {
		emit: async () => {},
		emitBeforeAgentStart: async () => undefined,
		hasHandlers: (eventType: string) => eventType === "session_stop",
		emitSessionStop: async () =>
			++sessionStopCalls === 1 ? { continue: true, additionalContext: "hook says continue" } : undefined,
	} as unknown as ExtensionRunner;
	// A handoff speculation that is still generating when each turn settles: speculation skips maintenance.
	const handoff = Promise.withResolvers<void>();
	const spy = spyOn(SessionMaintenance.prototype, "speculationCompletion").mockImplementation(method =>
		method === "handoff" ? handoff.promise : undefined,
	);
	try {
		const { session, mock } = h.create({
			model: getBundledModel("openai", "gpt-5")!,
			mock: {
				responses: [
					{ content: ["first settle"], stopReason: "stop" },
					{ content: ["after session_stop continuation"], stopReason: "stop" },
				],
			},
			settings: { "compaction.enabled": false, "retry.enabled": false },
			defaultRole: true,
			extensionRunner,
		});

		await session.prompt("Settle while the handoff runs");
		await session.waitForIdle();

		expect(sessionStopCalls).toBe(2);
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("hook says continue");
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	} finally {
		handoff.resolve();
		spy.mockRestore();
	}
});
