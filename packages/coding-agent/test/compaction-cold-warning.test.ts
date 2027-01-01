import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { coldDirIn } from "./helpers/account-id";
import { useModeHarness } from "./helpers/tcodingagen19";

const warning = "Older session entries will use a file in a fresh private temporary directory";

describe.skipIf(process.getuid === undefined)("cold-store warnings during compaction", () => {
	const h = useModeHarness();

	it.each(["automatic", "manual"] as const)("keeps the notice after %s compaction replays the chat", async kind => {
		const { dir, mode, session, term } = h;
		const { sessionManager } = session;
		sessionManager.appendMessage({ role: "user", content: "older body ".repeat(4096), timestamp: 1 });
		const firstKeptEntryId = sessionManager.appendMessage({ role: "user", content: "current prompt", timestamp: 2 });
		await mode.init();
		await mode.renderInitialMessages();
		fs.mkdirSync(coldDirIn(dir));
		fs.chmodSync(coldDirIn(dir), 0o755);
		spyOn(os, "tmpdir").mockReturnValue(dir);

		const result = { summary: "compacted history", firstKeptEntryId, tokensBefore: 1024 };
		const commit = () => {
			sessionManager.appendCompaction(result.summary, undefined, firstKeptEntryId, result.tokensBefore);
			const context = session.buildDisplaySessionContext();
			session.replaceMessagesFromSessionContext(context.messages);
			expect(sessionManager.coldStoreStats().storeBacking).toBe("fallback");
		};
		if (kind === "automatic") {
			await mode.eventController.handleEvent({
				type: "auto_compaction_start",
				reason: "threshold",
				action: "context-full",
			});
			commit();
			await mode.eventController.handleEvent({
				type: "auto_compaction_end",
				action: "context-full",
				result,
				aborted: false,
				willRetry: false,
			});
		} else {
			spyOn(session, "compact").mockImplementation(async () => {
				commit();
				return result;
			});
			expect(await mode.executeCompaction()).toBe("ok");
		}

		await term.waitFor(() => term.text().replace(/\s+/g, " ").includes(warning));
		await term.settle();
		expect(term.text().replace(/\s+/g, " ").split(warning)).toHaveLength(2);
	});

	it("restores the main warning after a focused agent rebuilds its own chat", async () => {
		const { dir, mode, session, term, model, modelRegistry } = h;
		const { sessionManager } = session;
		sessionManager.appendMessage({ role: "user", content: "older body ".repeat(4096), timestamp: 1 });
		const kept = sessionManager.appendMessage({ role: "user", content: "main prompt", timestamp: 2 });
		await mode.init();
		fs.mkdirSync(coldDirIn(dir));
		fs.chmodSync(coldDirIn(dir), 0o755);
		spyOn(os, "tmpdir").mockReturnValue(dir);
		sessionManager.appendCompaction("main history", undefined, kept, 1024);
		await mode.renderInitialMessages();
		const warningCount = () => term.text().replace(/\s+/g, " ").split(warning).length - 1;
		await term.waitFor(() => warningCount() > 0);
		await term.settle();
		expect(sessionManager.coldStoreStats().storeBacking).toBe("fallback");
		expect(warningCount()).toBe(1);

		const worker = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(dir),
			settings: Settings.isolated(),
			modelRegistry,
		});
		const registry = AgentRegistry.global();
		const id = "ColdWarningWorker";
		registry.register({ id, displayName: id, kind: "sub", session: worker, status: "idle" });
		try {
			await mode.focusAgentSession(id);
			expect(mode.viewSession).toBe(worker);
			await term.waitFor(() => !term.text().includes("main prompt"));
			await term.settle();
			expect(warningCount()).toBe(0);
			const firstKeptEntryId = worker.sessionManager.appendMessage({
				role: "user",
				content: "worker prompt",
				timestamp: 3,
			});
			const result = { summary: "worker history", firstKeptEntryId, tokensBefore: 1024 };
			worker.sessionManager.appendCompaction(result.summary, undefined, firstKeptEntryId, result.tokensBefore);
			await mode.eventController.handleEvent({
				type: "auto_compaction_end",
				action: "context-full",
				result,
				aborted: false,
				willRetry: false,
			});
			await term.waitFor(() => term.text().includes("worker prompt"));
			await term.settle();
			expect(term.text()).toContain("worker prompt");
			await mode.unfocusSession();
			await term.waitFor(() => term.text().includes("main prompt") && warningCount() > 0);
			await term.settle();
			expect(mode.viewSession).toBe(session);
			expect(term.text()).toContain("main prompt");
			expect(warningCount()).toBe(1);
		} finally {
			registry.unregister(id);
			await worker.dispose();
		}
	});
});
