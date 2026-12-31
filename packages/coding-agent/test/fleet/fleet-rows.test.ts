/**
 * Fleet rows (receipts, sent rows) a native host draws the moment they happen: the session saves
 * each at once, kept out of context, even while a run is live.
 */
import { describe, expect, it, vi } from "bun:test";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { PromptDroppedError } from "../../src/session/agent-session";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { FLEET_SENT_MESSAGE_TYPE } from "../../src/ui/fleet/types";
import { useInteractiveMode } from "../helpers/tcodingagen17";

describe("fleet rows", () => {
	const fixture = useInteractiveMode({ streaming: true });

	it("are saved where they showed while a run is live, kept out of context", async () => {
		const prompt = vi.fn(async () => {});
		const live = { activeToolExecutionUpdates: () => [], prompt } as unknown as AgentSessionHandle;
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(live);
		await fixture.mode.sendToAgent("UxDialogs", "tighten the radius");
		const rows = fixture.session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === FLEET_SENT_MESSAGE_TYPE);
		expect(rows).toMatchObject([
			{ display: true, excludeFromContext: true, details: { ref: "UxDialogs", text: "tighten the radius" } },
		]);
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("reports a message that the agent's session refuses", async () => {
		const prompt = async (_text: string, options?: { throwOnDrop?: boolean }) => {
			if (options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		};
		const live = { activeToolExecutionUpdates: () => [], prompt } as unknown as AgentSessionHandle;
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(live);
		const reported = Promise.withResolvers<void>();
		const error = vi.spyOn(fixture.mode, "showError").mockImplementation(() => reported.resolve());
		await fixture.mode.sendToAgent("UxDialogs", "tighten the radius");
		await Promise.race([reported.promise, Bun.sleep(1_000)]);
		expect(error).toHaveBeenCalledTimes(1);
	});
});
