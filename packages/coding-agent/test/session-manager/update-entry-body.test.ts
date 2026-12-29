import { describe, expect, it } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMsg, userMsg } from "../utilities";

function setInputTokens(entry: SessionEntry, input: number): void {
	if (entry.type !== "message" || entry.message.role !== "assistant") throw new Error("Expected an assistant turn");
	entry.message.usage.input = input;
}

describe("SessionManager.updateEntryBody", () => {
	it("counts the usage of an entry again after updateEntryBody changes it", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt"));
		const reply = session.appendMessage(assistantMsg("reply"));
		expect(session.getUsageStatistics().input).toBe(1);

		session.updateEntryBody(reply, entry => setInputTokens(entry, 40));
		expect(session.getUsageStatistics().input).toBe(40);
	});

	it("counts the usage of an entry again after updateEntryBody throws midway", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt"));
		const reply = session.appendMessage(assistantMsg("reply"));
		expect(session.getUsageStatistics().input).toBe(1);

		expect(() =>
			session.updateEntryBody(reply, entry => {
				setInputTokens(entry, 40);
				throw new Error("midway");
			}),
		).toThrow("midway");
		expect(session.getUsageStatistics().input).toBe(40);
	});
});
