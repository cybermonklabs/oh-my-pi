import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const COOLDOWN_MS = 5 * 60 * 1000;
const h = useSessionHarness({ anthropic: "k", openai: "k", google: "k" });
afterEach(() => vi.restoreAllMocks());

it("goes back to the primary model once its cooldown ends during an automatic retry saga, and still ends the saga", async () => {
	const fallbacks = [getBundledModel("openai", "gpt-4o-mini")!, getBundledModel("google", "gemini-2.0-flash")!];
	const requestedModels: string[] = [];
	const mock = createMockModel();
	const realDateNow = Date.now.bind(Date);
	let wallClockOffset = 0;
	vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + wallClockOffset);
	mockSchedulerWaitWithClock();
	const { session } = h.create({
		streamFn: (model, context, options) => {
			requestedModels.push(`${model.provider}/${model.id}`);
			if (requestedModels.length > 40) throw new Error(`Infinite retry loop: ${requestedModels.join(" -> ")}`);
			wallClockOffset += COOLDOWN_MS + 1;
			mock.push({ throw: "Unable to connect. Is the computer able to access the url?" });
			return mock.stream(model, context, options);
		},
		settings: {
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxRetries": 3,
			"retry.fallbackChains": { default: fallbacks.map(model => `${model.provider}/${model.id}`) },
		},
		defaultRole: true,
	});
	const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_end") retryEnds.push(event);
	});

	const promptPromise = session.prompt("trigger the bug");
	await session.waitForIdle();
	await promptPromise;

	const primary = "anthropic/claude-sonnet-4-5";
	expect(requestedModels[0]).toBe(primary);
	for (const model of fallbacks) {
		const fallback = `${model.provider}/${model.id}`;
		expect(requestedModels.filter(requested => requested === fallback)).toHaveLength(1);
		expect(requestedModels[requestedModels.indexOf(fallback) + 1]).toBe(primary);
	}
	expect(requestedModels.length).toBeLessThanOrEqual(40);
	const terminalEnd = retryEnds.find(event => event.success === false);
	expect(terminalEnd).toBeDefined();
	expect(terminalEnd?.finalError).toContain("Unable to connect");
});
