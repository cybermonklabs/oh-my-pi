import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { SessionStopEvent, SessionStopEventResult } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction/types";
import {
	cfgCompactionMethodOrder,
	cfgCompactionRemoteEndpoint,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	assistantMessage,
	compactionResult,
	inlineExtensionRunner,
	stubTool,
	toolCallResponse,
	useSessionHarness,
} from "./helpers/agent-session-8";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const FAILED = expect.stringContaining("Compaction failed: context is still");

/** Distinct words, so the tokenizer cannot collapse them: about 3 tokens each. */
function words(count: number): string {
	return Array.from({ length: count }, (_, i) => `w${i * 7919}`).join(" ");
}

describe("automatic compaction method chain", () => {
	const harness = useSessionHarness();

	async function start(
		methodOrder: CompactionMethod[],
		responses: MockResponse[],
		seed?: (m: SessionManager) => void,
		hookSummarizes = true,
		idle = false,
		config: Partial<AgentSessionConfig> = {},
		settings: Record<string, unknown> = {},
	) {
		harness.authStorage.keys.setRuntime("mock", "test-key");
		const mock = createMockModel({ contextWindow: 400_000, responses });
		const sessionManager = SessionManager.inMemory(harness.cwd);
		seed?.(sessionManager);
		const tools = [stubTool("noop")];
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("session_stop", event => {
				state.stopHooks++;
				state.ends.push("stop");
				state.stopEvents.push({ ...event, messages: structuredClone(event.messages) });
				return state.stopAnswers.shift();
			});
			pi.on("session_stop", () => {
				state.ends.push("later stop handler");
			});
			pi.on("agent_end", event => {
				state.ends.push(event.willContinue ? "loop end" : "run end");
			});
			if (!hookSummarizes) return;
			pi.on("session_before_compact", event => ({ compaction: compactionResult(event.preparation) }));
		});
		const { session } = harness.create({
			mock,
			model: mock,
			sessionManager,
			tools,
			agent: {
				convertToLlm,
				initialState: { model: mock, tools, messages: sessionManager.buildSessionContext().messages },
			},
			config: { extensionRunner, ...config },
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": methodOrder,
				"compaction.thresholdTokens": 100_000,
				"compaction.midTurnEnabled": true,
				"compaction.idleEnabled": idle,
				"compaction.autoContinue": false,
				"todo.enabled": false,
				modelRoles: { smol: "anthropic/claude-haiku-4-5" },
				...settings,
			},
		});
		const state = {
			session,
			sessionManager,
			mock,
			notices: [] as string[],
			methods: [] as string[],
			passesBefore: [] as number[],
			stopHooks: 0,
			stopEvents: [] as SessionStopEvent[],
			/** What the first stop handler answers at its next passes, in order; nothing once it is empty. */
			stopAnswers: [] as SessionStopEventResult[],
			/** Stop handlers and extension `agent_end`s, in order. */
			ends: [] as string[],
		};
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "warning") state.notices.push(event.message);
			else if (event.type === "auto_compaction_start") {
				state.methods.push(event.action);
				state.passesBefore.push(mock.calls.length);
			}
		});
		return state;
	}

	/** Tool steps billed over the trigger, then an answer. */
	function overTrigger(id: string, steps: number): MockResponse[] {
		const calls = Array.from({ length: steps }, (_, i): MockResponse => ({
			...toolCallResponse("noop", {}, `${id}-${i}`),
			usage: { input: 190_000 },
		}));
		return [...calls, { content: ["done"], usage: { input: 190_000 } }];
	}

	/** A small finished turn, then one whose tool result alone is over the recovery band. */
	function largeLastTurn(manager: SessionManager): void {
		const now = Date.now();
		manager.appendMessage({ role: "user", content: "first", timestamp: now });
		manager.appendMessage(assistantMessage("first answer"));
		manager.appendMessage({ role: "user", content: "second", timestamp: now });
		manager.appendMessage({
			...assistantMessage(""),
			content: [{ type: "toolCall", id: "big", name: "noop", arguments: {} }],
			stopReason: "toolUse",
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "big",
			toolName: "noop",
			content: [{ type: "text", text: words(50_000) }],
			isError: false,
			timestamp: now,
		});
	}

	it("runs no pass at the steps after a failed pass, tries again at the turn's end, and reports the failure once", async () => {
		const state = await start(["shake"], [...overTrigger("a", 5), { content: ["again"], usage: { input: 190_000 } }]);

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(6);
		expect(state.passesBefore).toEqual([1, 6]);
		await state.session.prompt("two");
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(7);
		// The turn that just ended tried already, so the next prompt goes out without another pass.
		expect(state.passesBefore).toEqual([1, 6, 7]);
		expect(state.notices).toEqual([FAILED]);
	});

	it.each([
		{ name: "blocks follow-up turns while over the ceiling", input: 190_000, calls: 1 },
		{ name: "allows follow-up turns under it", input: 1_000, calls: 2 },
	])("$name", async ({ input, calls }) => {
		const state = await start(["shake"], [{ content: ["done"], usage: { input } }, { content: ["went on"] }]);
		state.stopAnswers.push({ continue: true, additionalContext: "Go on." });

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(calls);
		expect(state.stopHooks).toBe(calls);
	});

	describe("the stop handlers after a failed pass", () => {
		const HINT = "Context that only a stop handler asks for.";

		function activateGoal(session: AgentSession): void {
			const now = Date.now();
			session.setGoalModeState({
				enabled: true,
				mode: "active",
				goal: {
					id: "goal",
					objective: "Finish the work.",
					status: "active",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: now,
					updatedAt: now,
				},
			});
		}

		/** A finished turn for the summarizer. */
		function smallTurn(manager: SessionManager): void {
			manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			manager.appendMessage(assistantMessage("first answer"));
		}
		const answered = ["stop", "later stop handler", "run end"];
		const advisory: SessionStopEventResult = { continue: true, additionalContext: HINT };
		const block: SessionStopEventResult = { decision: "block", reason: HINT };

		it.each<{ goal: boolean; name: string; answer: SessionStopEventResult | undefined; ends: string[] }>([
			{ goal: false, name: "nothing", answer: undefined, ends: answered },
			{ goal: true, name: "nothing", answer: undefined, ends: answered },
			{
				goal: false,
				name: "a continuation",
				answer: advisory,
				ends: ["stop", "later stop handler", "loop end", ...answered],
			},
			{
				goal: true,
				name: "a continuation",
				answer: advisory,
				ends: ["stop", "later stop handler", "loop end", ...answered],
			},
			{ goal: false, name: "a block", answer: block, ends: ["stop", "loop end", ...answered] },
			{ goal: true, name: "a block", answer: block, ends: ["stop", "loop end", ...answered] },
		])(
			"takes one more turn only where a stop handler asks for it, when the provider refuses the summary: $name, active goal $goal",
			async ({ goal, answer, ends }) => {
				vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
				// Every reply reports the full context again.
				const full: MockResponse = { content: ["done"], usage: { input: 190_000 } };
				const state = await start(["soft"], [full, full, full], smallTurn, false);
				if (goal) activateGoal(state.session);
				if (answer) state.stopAnswers.push(answer);

				await state.session.prompt("one");
				await state.session.waitForIdle();
				expect(state.ends).toEqual(ends);
				expect(state.mock.calls).toHaveLength(answer ? 2 : 1);
				expect(state.passesBefore).toEqual(answer ? [1, 2] : [1]);
				expect(JSON.stringify(state.mock.calls[1]?.context.messages ?? []).includes(HINT)).toBe(
					answer !== undefined,
				);
				expect(state.stopEvents.map(event => event.stop_hook_active)).toEqual(answer ? [false, true] : [false]);
			},
		);

		it("stops after 8 more turns when a stop handler asks for one each time and the provider refuses each summary", async () => {
			vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
			const full: MockResponse = { content: ["done"], usage: { input: 190_000 } };
			const state = await start(
				["soft"],
				Array.from({ length: 12 }, () => full),
				smallTurn,
				false,
			);
			state.stopAnswers.push(...Array.from({ length: 12 }, () => advisory));

			await state.session.prompt("one");
			await state.session.waitForIdle();
			expect(state.mock.calls).toHaveLength(9);
			expect(state.ends.at(-1)).toBe("run end");
		});

		it.each([
			{ name: "nothing", answer: undefined },
			{ name: "a continuation", answer: advisory },
			{ name: "a block", answer: block },
		])(
			"runs every stop handler once and drops the answer when a summary leaves no headroom: $name",
			async ({ answer }) => {
				const state = await start(
					["soft"],
					[{ content: ["done"], usage: { input: 190_000 } }, { content: ["next"] }],
					largeLastTurn,
				);
				// The usage stays over the ceiling although the pass commits its summary.
				const usage = vi.spyOn(state.session, "getContextUsage").mockReturnValue({
					tokens: 190_000,
					contextWindow: 400_000,
					percent: 47.5,
				});
				if (answer) state.stopAnswers.push(answer);

				await state.session.agent.continue();
				await state.session.waitForIdle();
				expect(state.notices).toContainEqual(FAILED);
				expect(state.ends).toEqual(answered);
				expect(state.mock.calls).toHaveLength(1);
				const messages: AgentMessage[] = state.stopEvents[0]?.messages ?? [];
				expect(messages).toContainEqual(
					expect.objectContaining({ role: "compactionSummary", summary: "compacted" }),
				);
				expect(JSON.stringify(messages)).not.toContain("first answer");

				// The dropped answer reaches no later request.
				usage.mockRestore();
				await state.session.prompt("two");
				await state.session.waitForIdle();
				expect(JSON.stringify(state.mock.calls[1]?.context.messages)).toContain("two");
				expect(JSON.stringify(state.mock.calls[1]?.context.messages)).not.toContain(HINT);
			},
		);

		it("leaves the stop handlers to the end of the turn that a background result starts", async () => {
			const jobs = new AsyncJobManager({});
			const result = Promise.withResolvers<string>();
			try {
				const state = await start(
					["shake"],
					[
						{ content: ["done"], usage: { input: 190_000 } },
						{ content: ["read it"], usage: { input: 190_000 } },
					],
					undefined,
					true,
					false,
					{ asyncJobManager: jobs, agentId: MAIN_AGENT_ID },
				);
				jobs.register("bash", "build", () => result.promise, { ownerId: MAIN_AGENT_ID });

				await state.session.prompt("one");
				await state.session.waitForIdle();
				expect(state.ends).toEqual(["loop end"]);
				result.resolve("build passed");
				await state.session.waitForRunEnd();
				expect(state.mock.calls).toHaveLength(2);
				expect(state.ends).toEqual(["loop end", "stop", "later stop handler", "run end"]);
			} finally {
				result.resolve("build passed");
				await jobs.dispose();
			}
		});
	});

	it("sends a prompt that takes context over the ceiling", async () => {
		const state = await start(["shake"], [{ content: ["done"], usage: { input: 190_000 } }]);

		await state.session.prompt(words(50_000), { throwOnDrop: true });
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(1);
		expect(state.passesBefore).toEqual([0, 1]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("tries every method in order, then none until the turn ends", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = await start(["shake", "smolscan"], overTrigger("a", 6));

		await state.session.prompt("one");
		await state.session.waitForIdle();
		// The first smolscan compacts what precedes the prompt; the second has nothing left. The turn's end tries again.
		expect(state.mock.calls).toHaveLength(7);
		expect(state.methods.map((method, i) => `${state.passesBefore[i]} ${method}`)).toEqual([
			"1 shake",
			"1 smolscan",
			"2 shake",
			"2 smolscan",
			"7 shake",
			"7 smolscan",
		]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("compacts again after the method order changes", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = await start(["shake"], overTrigger("a", 4));

		await state.session.prompt("one");
		await state.session.waitForIdle();
		cfgCompactionMethodOrder.override(state.session.settings, ["smolscan", "shake"]);
		await state.session.prompt("two");
		await state.session.waitForIdle();
		// The first turn's failed pass and the retry at its end, then the new order before the next request.
		expect(state.methods.slice(0, 3)).toEqual(["shake", "shake", "smolscan"]);
		expect(state.passesBefore[2]).toBe(5);
	});

	it("walks the chain a manual pass resolved when the method order gets shorter while its first method runs", async () => {
		const state = await start(["remote", "handoff", "shake"], [], largeLastTurn, false);
		cfgCompactionRemoteEndpoint.override(state.session.settings, "http://127.0.0.1:1/compact");
		const compact = vi.spyOn(compactionModule, "compact").mockImplementationOnce(async () => {
			cfgCompactionMethodOrder.override(state.session.settings, ["remote", "soft"]);
			throw new Error("the first method failed");
		});
		compact.mockImplementation(async preparation => compactionResult(preparation));

		expect((await state.session.compact()).summary).toBeTruthy();
		expect(compact).toHaveBeenCalledTimes(2);
	});

	it("does not hold a failure against a model that replaced the one the pass measured", async () => {
		const next = createMockModel({ id: "next-model", contextWindow: 400_000, responses: overTrigger("b", 2) });
		const state = await start(["smolscan"], overTrigger("a", 4), largeLastTurn);
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			if (state.session.model?.id !== next.id) await state.session.setModelTemporary(next);
			throw new Error("400 invalid request");
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();
		// The old model's pass, then the new model's own, whose dead end is the only one reported, and the turn's end.
		expect(state.methods).toEqual(["smolscan", "smolscan", "smolscan"]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("hands the original history to a later summarizer when smolscan would not free enough", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = await start(["smolscan", "soft"], overTrigger("a", 1), largeLastTurn);

		// Answers the seeded tool result, so the large turn is still the last one when the pass runs.
		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.methods.slice(0, 2)).toEqual(["smolscan", "context-full"]);
		const compactions = state.sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(compactions.map(entry => entry.method)).not.toContain("smolscan");
	});

	it.each([
		{ name: "shake frees too little", next: "shake" as const },
		{ name: "the summarizer fails", next: "soft" as const },
	])("commits the held smolscan result, with its rescue, when $name", async ({ next }) => {
		const smol = vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		if (next === "soft") {
			// Without the hook's summary the mock model's missing summarizer reply fails the method.
			vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		}
		const responses = [...overTrigger("a", 1).slice(0, 1), { content: ["done"], usage: { input: 1_000 } }];
		const state = await start(["smolscan", next], responses, largeLastTurn, next !== "soft");

		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.methods).toEqual(["smolscan", next === "soft" ? "context-full" : "shake", "smolscan"]);
		expect(smol).toHaveBeenCalledTimes(1);
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		// The rescue moved the large result out of context, so the pass succeeded.
		expect(JSON.stringify(state.session.messages)).not.toContain(words(50_000).slice(-200));
		expect(state.notices).toEqual([]);
	});

	describe("after a /clear", () => {
		const CLEARED = "cleared-secret-plan";

		/** A conversation with a large tool result, a `/clear`, and two small finished turns. With `compacted`, a
		 *  compaction stands before the large result. */
		const clearedConversation = (compacted: boolean) => (manager: SessionManager) => {
			const kept = manager.appendMessage({ role: "user", content: `Follow the ${CLEARED}.`, timestamp: Date.now() });
			manager.appendMessage(assistantMessage("Understood."));
			if (compacted) manager.appendCompaction(`Summary of the ${CLEARED}.`, undefined, kept, 150_000);
			largeLastTurn(manager);
			// Long enough that a shake does not keep the large result as recent.
			manager.appendMessage(assistantMessage(`This follows the ${CLEARED}. ${words(20_000)}`));
			manager.appendResetBoundary();
			for (const turn of ["third", "fourth"]) {
				manager.appendMessage({ role: "user", content: turn, timestamp: Date.now() });
				manager.appendMessage(assistantMessage(`${turn} answer`));
			}
		};
		const histories = [
			{ history: "no compaction before it", compacted: false },
			{ history: "a compaction before it", compacted: true },
		];

		// Its summary is newer than the clear, so every later request would carry the cleared turns again.
		it.each(histories)("keeps the cleared turns from smolscan, with $history", async ({ compacted }) => {
			const smol = vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
			const state = await start(["smolscan"], overTrigger("a", 1), clearedConversation(compacted));

			await state.session.prompt("one");
			await state.session.waitForIdle();

			expect(smol).toHaveBeenCalled();
			expect(JSON.stringify(smol.mock.calls.map(([, context]) => context))).not.toContain(CLEARED);
			expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
			expect(JSON.stringify(state.session.messages)).not.toContain(CLEARED);
		});

		// Text of the cleared turns is in no request: dropping it frees nothing, whatever it counts.
		it.each(histories)("tries the method after a shake, with $history", async ({ compacted }) => {
			const responses = [...overTrigger("a", 1).slice(0, 1), { content: ["done"], usage: { input: 1_000 } }];
			const state = await start(["shake", "soft"], responses, clearedConversation(compacted));

			await state.session.prompt("one");
			await state.session.waitForIdle();

			expect(state.methods).toEqual(["shake", "context-full"]);
		});
	});

	it("shortens text before it removes images when shake frees too little", async () => {
		const image: ImageContent = { type: "image", data: "iVBORw0KGgo", mimeType: "image/png" };
		const responses = [...overTrigger("a", 1).slice(0, 1), { content: ["done"], usage: { input: 1_000 } }];
		const state = await start(["shake", "soft"], responses, manager => {
			manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			manager.appendMessage(assistantMessage("first answer"));
		});
		const [tool] = state.session.agent.state.tools;
		vi.spyOn(tool!, "execute").mockResolvedValue({ content: [{ type: "text", text: words(50_000) }, image] });
		vi.spyOn(state.session, "shake").mockResolvedValueOnce({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 5_000,
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();

		const sent = JSON.stringify(state.session.messages);
		expect(sent).toContain(image.data);
		expect(sent).not.toContain(words(50_000).slice(-200));
		expect(state.methods).toEqual(["shake", "context-full"]);
	});

	it("gives a model that replaced the measured one mid-run its own pass at the next step", async () => {
		const next = createMockModel({ id: "next-model", contextWindow: 400_000 });
		const state = await start(["shake"], overTrigger("a", 4));
		const before: number[] = [];
		state.session.subscribe(event => {
			if (event.type === "auto_compaction_start") before.push(state.mock.calls.length);
		});
		const shake = state.session.shake.bind(state.session);
		vi.spyOn(state.session, "shake").mockImplementationOnce(async (mode, options) => {
			const result = await shake(mode, options);
			state.session.agent.setModel(next);
			return result;
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();
		// The new model's own pass at step 2 fails; the next one waits for the turn's end.
		expect(before).toEqual([1, 2, 5]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("compacts again once context was back in the recovery band", async () => {
		const small: MockResponse = { ...toolCallResponse("noop", {}, "small"), usage: { input: 1_000 } };
		const state = await start(["shake"], [...overTrigger("a", 3).slice(0, 3), small, ...overTrigger("b", 3)]);

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(8);
		// None before request 5: the reply it follows was billed under the ceiling.
		expect(state.passesBefore).toEqual([1, 5, 8]);
		expect(state.notices).toEqual([FAILED, FAILED]);
	});

	it("runs no idle pass after a failed one", async () => {
		const state = await start(["shake"], overTrigger("a", 2), largeLastTurn, true, true);

		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.notices).toEqual([FAILED]);
		await state.session.runIdleCompaction({ methods: ["shake"] });
		expect(state.passesBefore).toEqual([1, 3]);
	});

	it("reports nothing when a pass lands between the recovery band and the ceiling", async () => {
		const billed: MockResponse = { ...toolCallResponse("noop", {}, "a"), usage: { input: 105_000 } };
		const state = await start(["shake"], [billed, { content: ["done"], usage: { input: 90_000 } }]);
		vi.spyOn(state.session, "shake").mockImplementation(async () => {
			const { messages } = state.session.agent.state;
			state.session.agent.replaceMessages(
				messages.map(message =>
					message.role === "user" ? { ...message, content: "shortened by the pass" } : message,
				),
			);
			return { mode: "elide", toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 15_000 };
		});

		await state.session.prompt(words(5_000));
		await state.session.waitForIdle();
		expect(state.methods).toEqual(["shake"]);
		expect(state.mock.calls).toHaveLength(2);
		expect(state.notices).toEqual([]);
	});

	it("reports it once and continues when the only summarizer fails", async () => {
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		const state = await start(["soft"], overTrigger("a", 3), largeLastTurn, false);

		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.mock.calls).toHaveLength(4);
		expect(state.passesBefore).toEqual([1, 4]);
		expect(state.notices).toEqual([FAILED]);
	});

	it("compacts again when the model rejects a request as too long", async () => {
		const overflow: MockResponse = {
			stopReason: "error",
			errorMessage: "prompt is too long: 410000 tokens > 400000 maximum",
		};
		const state = await start(["shake"], [...overTrigger("a", 3).slice(0, 3), overflow, { content: ["done"] }]);
		const reasons: string[] = [];
		state.session.subscribe(event => {
			if (event.type === "auto_compaction_start") reasons.push(event.reason);
		});

		await state.session.prompt("one");
		await state.session.waitForIdle();
		expect(reasons).toEqual(["threshold", "overflow"]);
	});

	describe("while the summarizer's provider is unavailable", () => {
		/**
		 * Summary requests of one pass with the default retry settings: 7 to each of the two models with a model after
		 * them (their waits stop short of 30 s), then 10 to the last, until the pass's silence limit ends it.
		 */
		const FULL_PASS = 24;
		/** One request to each of the three models, and no wait between them. */
		const ONE_EACH = 3;

		/** A soft-only session whose summary requests fail, with retries on a fake clock, and what each pass did. */
		async function unavailable(responses: MockResponse[], seed?: (m: SessionManager) => void) {
			mockSchedulerWaitWithClock();
			const state = await start(["soft"], responses, seed, false, false, {}, { "retry.enabled": true });
			const summaries = vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
				throw new Error("503 upstream unavailable");
			});
			const passes: { requests: number; waitedMs: number }[] = [];
			let started = { requests: 0, at: 0 };
			state.session.subscribe(event => {
				if (event.type === "auto_compaction_start")
					started = { requests: summaries.mock.calls.length, at: Date.now() };
				else if (event.type === "auto_compaction_end") {
					passes.push({
						requests: summaries.mock.calls.length - started.requests,
						waitedMs: Date.now() - started.at,
					});
				}
			});
			return { ...state, summaries, passes };
		}

		it("sends each request once at the end of a turn whose first pass spent the retries", async () => {
			const state = await unavailable([{ content: ["done"], usage: { input: 190_000 } }], largeLastTurn);

			await state.session.prompt("one");
			await state.session.waitForIdle();
			expect(state.passesBefore).toEqual([0, 1]);
			expect(state.passes.map(pass => pass.requests)).toEqual([FULL_PASS, ONE_EACH]);
			expect(state.passes[1].waitedMs).toBeLessThan(1_000);
			expect(state.notices).toEqual([FAILED]);
		});

		it("compacts at the end of that turn once the provider is back, and starts the follow-up turn", async () => {
			const state = await unavailable(
				[{ content: ["done"], usage: { input: 190_000 } }, { content: ["went on"] }],
				largeLastTurn,
			);
			state.summaries.mockImplementation(async preparation => {
				if (state.mock.calls.length === 0) throw new Error("503 upstream unavailable");
				return compactionResult(preparation);
			});
			state.stopAnswers.push({ continue: true, additionalContext: "Go on." });

			await state.session.prompt("one");
			await state.session.waitForIdle();
			expect(state.passes.map(pass => pass.requests)).toEqual([FULL_PASS, 1]);
			expect(state.mock.calls).toHaveLength(2);
		});

		it("keeps every retry at the end of a turn whose first pass did not fail", async () => {
			const state = await unavailable([{ content: ["done"], usage: { input: 190_000 } }]);

			await state.session.prompt("one");
			await state.session.waitForIdle();
			expect(state.passesBefore).toEqual([1]);
			expect(state.passes.map(pass => pass.requests)).toEqual([FULL_PASS]);
		});

		it("keeps every retry at the end of the next turn", async () => {
			const state = await unavailable(
				[
					{ content: ["done"], usage: { input: 190_000 } },
					{ content: ["again"], usage: { input: 190_000 } },
				],
				largeLastTurn,
			);

			await state.session.prompt("one");
			await state.session.waitForIdle();
			await state.session.prompt("two");
			await state.session.waitForIdle();
			// The failure holds, so the second prompt goes out without a pass; the one at its end has the whole budget.
			expect(state.passesBefore).toEqual([0, 1, 2]);
			expect(state.passes.map(pass => pass.requests)).toEqual([FULL_PASS, ONE_EACH, FULL_PASS]);
		});

		describe("when the model rejects that turn's request as too long", () => {
			const TOO_LONG: MockResponse = {
				stopReason: "error",
				errorMessage: "prompt is too long: 410000 tokens > 400000 maximum",
			};

			/** Finished turns of two long messages each, which a soft summary shortens. */
			const history = (turns: number) => (manager: SessionManager) => {
				for (let i = 0; i < turns; i++) {
					manager.appendMessage({ role: "user", content: words(3_000), timestamp: Date.now() });
					manager.appendMessage(assistantMessage(words(3_000)));
				}
			};

			it("sends each request of the recovery once after a first pass that spent the retries", async () => {
				const state = await unavailable([TOO_LONG, { content: ["done"] }], largeLastTurn);

				await state.session.prompt("one");
				await state.session.waitForIdle();
				expect(state.passes.map(pass => pass.requests)).toEqual([FULL_PASS, ONE_EACH]);
				expect(state.passes[1].waitedMs).toBeLessThan(1_000);
			});

			it("compacts with that one request once the provider is back", async () => {
				// Fourteen turns are over the ceiling, so the pass before the turn runs and fails.
				const state = await unavailable([TOO_LONG, { content: ["done"] }], history(14));
				state.summaries.mockImplementation(async preparation => {
					if (state.mock.calls.length === 0) throw new Error("503 upstream unavailable");
					return compactionResult(preparation);
				});

				await state.session.prompt("one");
				await state.session.waitForIdle();
				expect(state.passes.map(pass => pass.requests)).toEqual([FULL_PASS, 1]);
				expect(state.sessionManager.getLatestCompaction()?.summary).toBe("compacted");
			});

			it("keeps every retry of the recovery in a turn whose first pass did not fail", async () => {
				// Four turns are under the ceiling, so no pass runs before the turn.
				const state = await unavailable([TOO_LONG, { content: ["done"] }], history(4));

				await state.session.prompt("one");
				await state.session.waitForIdle();
				expect(state.passes.map(pass => pass.requests)).toEqual([FULL_PASS]);
			});
		});
	});
});
