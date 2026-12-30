/**
 * Producer contract: when a session_stop hook schedules a hidden continuation turn, the
 * extension agent_end for that intermediate settle sets willContinue so subscribers (Warp)
 * do not emit a terminal stop before the continuation runs.
 */
import { expect, it, spyOn } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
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
