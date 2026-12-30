import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { messageTexts, stubTool, toolCallResponse, useSessionHarness } from "../helpers/agent-session-8";

/** The user texts that `manager` holds, each as often as it holds it. */
const userTexts = (manager: SessionManager): string[] =>
	manager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" ? messageTexts([entry.message]) : [],
		);

/** Stops the next flush of `manager` until `release` is called. */
function stallFlush(manager: SessionManager) {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const flush = manager.flush.bind(manager);
	vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
		reached.resolve();
		await released.promise;
		return flush();
	});
	return { reached: reached.promise, release: () => released.resolve() };
}

// If this regresses, a prompt sent while the store saves the outgoing session is answered from the old conversation and
// then stands in neither session.
describe("a prompt sent while the session is being left", () => {
	const harness = useSessionHarness();

	it.each(["new", "switch", "failed switch", "reload"] as const)(
		"runs once, in the session that follows: %s",
		async action => {
			const directory = path.join(harness.cwd, `sessions-${action.replace(" ", "-")}`);
			const manager = SessionManager.create(harness.cwd, directory);
			const { session, mock } = harness.create({
				sessionManager: manager,
				mock: { handler: { content: ["answer"] } },
			});
			await session.prompt("first");
			await session.waitForIdle();
			await manager.flush();
			const other = SessionManager.create(harness.cwd, directory);
			other.appendMessage({ role: "user", content: "other", timestamp: 1 });
			other.appendMessage(session.agent.state.messages.find(message => message.role === "assistant")!);
			await other.flush();
			const target = other.getSessionFile()!;
			await other.close();

			const { reached, release } = stallFlush(manager);
			const calls = mock.calls.length;
			// The mock model is in no registry, so a switch that does not keep the current model cannot restore it.
			const left = {
				new: () => session.newSession(),
				switch: () => session.switchSession(target, { keepModel: true }),
				"failed switch": () => session.switchSession(target).catch(() => false),
				reload: () => session.reload(),
			}[action]();
			await reached;
			const sent = session.prompt("second", { throwOnDrop: true });
			await Bun.sleep(20);
			const early = mock.calls.length - calls;
			release();
			await left;
			await sent;
			await session.waitForIdle();
			await manager.flush();

			const before = { new: [], switch: ["other"], "failed switch": ["first"], reload: ["first"] }[action];
			expect({
				early,
				stored: userTexts(manager),
				asked: messageTexts(mock.calls.at(-1)!.context.messages),
			}).toEqual({
				early: 0,
				stored: [...before, "second"],
				asked: expect.arrayContaining([...before, "second"]),
			});
			expect(mock.calls.length - calls).toBe(1);
		},
	);

	it("does not make /new wait for a tool that waits to submit input", async () => {
		const started = Promise.withResolvers<void>();
		const stopped = Promise.withResolvers<void>();
		const submits: AgentTool = {
			...stubTool("submits"),
			execute: async (_id, _args, signal) => {
				signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
				started.resolve();
				await stopped.promise;
				await session.sendCustomMessage({ customType: "note", content: "from the tool", display: false });
				return { content: [{ type: "text", text: "done" }] };
			},
		};
		const manager = SessionManager.create(harness.cwd, path.join(harness.cwd, "sessions-tool"));
		const { session } = harness.create({
			sessionManager: manager,
			tools: [submits],
			mock: { responses: [toolCallResponse("submits"), { content: ["answer"] }] },
		});
		const running = session.prompt("call the tool").catch(() => undefined);
		await started.promise;
		const outcome = await Promise.race([session.newSession(), Bun.sleep(5_000).then(() => "still waiting")]);
		expect(outcome).toBe(true);
		await running;
	});
});
