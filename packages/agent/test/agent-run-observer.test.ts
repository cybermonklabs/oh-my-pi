import { afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentRunObserver, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { DispatchHold } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { dispatchWhenOpen, reportDispatch } from "@oh-my-pi/pi-ai/utils/dispatch-hold";

/** Records every run report the agent makes, in order. */
function recordRuns(agent: Agent): string[] {
	const reports: string[] = [];
	const observer: AgentRunObserver = {
		started: run => reports.push(`started ${run}`),
		sent: run => reports.push(`sent ${run}`),
		retired: run => reports.push(`retired ${run}`),
		ended: run => reports.push(`ended ${run}`),
	};
	agent.setRunObserver(observer);
	return reports;
}

function createAgent(responses: MockResponse[], reportDispatch: boolean) {
	const mock = createMockModel({ responses });
	const agent = new Agent({
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
		// As a transport does: the request goes out past the loop's hold, which hears of it.
		streamFn: (model, context, options) => {
			if (reportDispatch) (options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
			return mock.stream(model, context, options);
		},
	});
	return { agent, mock };
}

describe("Agent run observer", () => {
	it("reports a run that is stopped in its gate as started and ended, never sent", async () => {
		const { agent, mock } = createAgent([{ content: ["Not sent."] }], true);
		const reports = recordRuns(agent);
		agent.addBeforeModelCall(() => {
			agent.abort(new Error("Stopped before send"));
		});
		await agent.prompt("Hello").catch(() => {});
		expect({ reports, calls: mock.calls.length }).toEqual({ reports: ["started 1", "ended 1"], calls: 0 });
	});

	it("reports a transport's dispatch once, before the reply", async () => {
		const { agent } = createAgent([{ content: ["Answer."] }], true);
		const reports = recordRuns(agent);
		await agent.prompt("Hello");
		expect(reports).toEqual(["started 1", "sent 1", "ended 1"]);
	});

	it("takes the provider's own output as evidence, and a local error with no output as none", async () => {
		const answered = createAgent([{ content: ["Answer."] }], false);
		const answeredReports = recordRuns(answered.agent);
		await answered.agent.prompt("Hello");
		const refused = createAgent([{ content: [], stopReason: "error", errorMessage: "refused locally" }], false);
		const refusedReports = recordRuns(refused.agent);
		await refused.agent.prompt("Hello");
		expect({ answeredReports, refusedReports }).toEqual({
			answeredReports: ["started 1", "sent 1", "ended 1"],
			refusedReports: ["started 1", "ended 1"],
		});
	});

	it("does not take output a local transform adds as evidence", async () => {
		const { agent } = createAgent([{ content: [], stopReason: "error", errorMessage: "refused locally" }], false);
		agent.transformAssistantMessage = async message => {
			message.content = [{ type: "text", text: "Added by an extension." }];
		};
		const reports = recordRuns(agent);
		await agent.prompt("Hello");
		expect(reports).toEqual(["started 1", "ended 1"]);
	});

	it("reports a continuation that claims the agent and ends without a loop", async () => {
		const { agent } = createAgent([], true);
		agent.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Earlier." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		});
		const reports = recordRuns(agent);
		const claimed: number[] = [];
		await expect(agent.continue(undefined, { onRunClaimed: run => claimed.push(run) })).rejects.toThrow(
			"Cannot continue from message role: assistant",
		);
		expect({ reports, claimed }).toEqual({ reports: ["started 1", "ended 1"], claimed: [1] });
	});

	it("retires a run a reset leaves behind, and closes its hold so it cannot send afterwards", async () => {
		const { agent, mock } = createAgent([{ content: ["Late."] }], true);
		const reports = recordRuns(agent);
		const gateHeld = Promise.withResolvers<void>();
		const releaseGate = Promise.withResolvers<void>();
		agent.addBeforeModelCall(async () => {
			gateHeld.resolve();
			await releaseGate.promise;
		});
		const running = agent.prompt("Hello").catch(() => {});
		await gateHeld.promise;
		agent.reset();
		expect(reports).toEqual(["started 1", "retired 1"]);
		releaseGate.resolve();
		await running;
		expect({ calls: mock.calls.length, sent: reports.includes("sent 1") }).toEqual({ calls: 0, sent: false });
		// The left-behind run's refusal reaches neither the history the reset cleared nor the listeners.
		expect(agent.state.messages).toEqual([]);
		// The agent is free again: the next turn runs and sends (the left-behind run's refused request took ordinal 2).
		await agent.prompt("Again");
		expect({ calls: mock.calls.length, reports }).toEqual({
			calls: 1,
			reports: ["started 1", "retired 1", "ended 1", "started 3", "sent 3", "ended 3"],
		});
	});

	describe("a run a reset leaves behind inside its transport's dispatch hold", () => {
		afterEach(() => {
			// The gate is process-global: never leak an engaged pause into other tests.
			agentPauseGate.resume();
		});

		it("refuses the request once the hold opens, and ends: it neither sends nor waits for good", async () => {
			const mock = createMockModel({ responses: [{ content: ["Late."] }] });
			const agent = new Agent({
				initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
				// As a transport does: await the loop's hold, probe it in the step that sends, report the send.
				streamFn: (model, context, options) => {
					const hold = options?.beforeDispatch as DispatchHold | undefined;
					// The pause engages once the run is inside its transport, so the run waits in the dispatch hold itself
					// (not at the loop's own pause point before the call).
					agentPauseGate.pause();
					return dispatchWhenOpen(hold, options?.signal, () => {
						const stream = mock.stream(model, context, options);
						reportDispatch(hold);
						return stream;
					});
				},
			});
			const reports = recordRuns(agent);
			const parked = Promise.withResolvers<void>();
			const originalWait = agentPauseGate.waitUntilResumed;
			agentPauseGate.waitUntilResumed = (signal?: AbortSignal) => {
				parked.resolve();
				return originalWait.call(agentPauseGate, signal);
			};
			try {
				const running = agent.prompt("Hello").catch(() => {});
				await parked.promise;
				agent.reset();
				agentPauseGate.resume();
				const ended = await Promise.race([
					running.then(() => true),
					new Promise<boolean>(resolve => setTimeout(() => resolve(false), 10_000)),
				]);
				expect({ ended, calls: mock.calls.length, reports, messages: agent.state.messages }).toEqual({
					ended: true,
					calls: 0,
					reports: ["started 1", "retired 1", "ended 1"],
					messages: [],
				});
			} finally {
				agentPauseGate.waitUntilResumed = originalWait;
			}
		});
	});
});
