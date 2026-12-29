import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { createAssistantMessage } from "../helpers/agent-session-setup";

afterEach(disposeTestSessions);

for (const transition of ["user branch", "/btw promotion"] as const) {
	it(`${transition} carries a saved spill into the new session`, async () => {
		const { session } = createTestSession({ sessionManager: "persisted" });
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Keep the earlier output", timestamp: Date.now() });
		const id = (await manager.saveArtifact("source artifact payload"))!;
		manager.appendMessage(createAssistantMessage(`Full output: local://${id}.log`));
		const selected = manager.appendMessage({ role: "user", content: "Branch point", timestamp: Date.now() });
		await manager.flush();
		const original = manager.getSessionFile()!;
		const source = (await manager.getArtifactPath(id))!;
		expect(await Bun.file(source).text()).toBe("source artifact payload");
		await Bun.write(path.join(manager.getArtifactsDir()!, "worker.md"), "worker output");
		session.agent.replaceMessages(manager.buildSessionContext().messages);

		let cancelled: boolean;
		if (transition === "user branch") {
			({ cancelled } = await session.branch(selected));
		} else {
			({ cancelled } = await session.branchFromBtw(
				"Side question",
				createAssistantMessage("Side answer"),
				selected,
				manager.getSessionId(),
			));
		}
		expect(cancelled).toBe(false);
		expect(manager.getSessionFile()).not.toBe(original);
		const destination = await manager.getArtifactPath(id);
		expect(destination).not.toBe(source);
		expect(destination).not.toBeNull();
		expect(await Bun.file(destination!).text()).toBe("source artifact payload");
		expect(await Bun.file(path.join(manager.getArtifactsDir()!, "worker.md")).text()).toBe("worker output");
	});
}
