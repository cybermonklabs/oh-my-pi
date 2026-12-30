/**
 * A subagent whose session is disposed while the task executor still drives its run (its parent's teardown, a
 * release of the agent) ends that run: `runSubprocess` returns, and the drive neither waits on nor prompts the
 * disposed session again. A drive that kept looping there would await only promises that already settled, so no
 * timer or I/O callback of the process would run again: the test counts the drive's waits instead of timing them.
 * Dispose can start during any of the drive's waits (a turn, a yield reminder, a step report): none of them sends
 * the disposed session another turn after it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __saveDirsForTests } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	quietWorkerSettings,
	sessionEvents,
	toolEnd,
	useMockWorkspace,
} from "../helpers/Ucodingagen10";

const AGENT_ID = "DisposedMidRun";
/** A drive that stopped makes no wait on its disposed session's run end; a spinning one reaches this many at once. */
const SPIN_BOUND = 100;

let restoreDirs: () => void;
beforeEach(() => {
	restoreDirs = __saveDirsForTests();
});
const workspace = useMockWorkspace("@omp-disposed-run-", "test/executor-disposed-session");
afterEach(() => {
	vi.restoreAllMocks();
	AsyncJobManager.resetForTests();
	IrcBus.resetGlobalForTests();
	restoreDirs();
});

/**
 * Runs a real child session whose model answers its first `textTurns` turns with text alone (no `yield`) and then
 * holds a turn in a tool that ignores the abort; disposes the child inside that held turn, and counts what the drive
 * did to the disposed session after.
 */
async function disposeDuringHeldTurn(textTurns: number) {
	const toolStarted = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let turns = 0;
	const model = createMockModel({
		handler: context => {
			if (!context.tools?.some(tool => tool.name === "hold")) return { content: ["label"] };
			return ++turns <= textTurns
				? { content: ["not done yet"] }
				: { content: [{ type: "toolCall", name: "hold", arguments: {} }] };
		},
	});
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
	try {
		const run = runSubprocess({
			cwd: workspace.join("home", "work"),
			artifactsDir: workspace.join("artifacts"),
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["hold"], source: "bundled" },
			task: "hold until released",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({ "todo.enabled": false }),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			outputSchema: {},
			customTools: [
				{
					name: "hold",
					label: "Hold",
					description: "Holds the turn until the test releases it.",
					parameters: type({}),
					loadMode: "essential",
					// Ignores the abort, so the turn the dispose aborts ends only once released.
					async execute() {
						toolStarted.resolve();
						await release.promise;
						return { content: [{ type: "text", text: "released" }] };
					},
				},
			],
		});
		await toolStarted.promise;
		const child = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		// Dispose detaches the provider interceptor right before it drains the aborted turn, after its last step that
		// closes an open run (ending the session's own jobs): the turn released there ends after that step.
		const setInterceptor = child.agent.setProviderResponseInterceptor.bind(child.agent);
		vi.spyOn(child.agent, "setProviderResponseInterceptor").mockImplementation(interceptor => {
			setInterceptor(interceptor);
			if (interceptor === undefined && child.isDisposed) release.resolve();
		});
		let runEndWaitsAfterDispose = 0;
		const waitForRunEnd = child.waitForRunEnd.bind(child);
		vi.spyOn(child, "waitForRunEnd").mockImplementation(() => {
			// A spinning drive lets no timer fire, so only this count can stop it.
			if (child.isDisposed && ++runEndWaitsAfterDispose >= SPIN_BOUND) {
				return Promise.reject(new Error(`Waited ${SPIN_BOUND} times for the run end of a disposed session`));
			}
			return waitForRunEnd();
		});
		let promptsAfterDispose = 0;
		const prompt = child.prompt.bind(child);
		vi.spyOn(child, "prompt").mockImplementation((text, options) => {
			if (!child.isDisposed) return prompt(text, options);
			// A disposed session never settles a prompt: count it and answer at once, so the run ends and shows the count.
			promptsAfterDispose++;
			return Promise.resolve(false);
		});

		await child.dispose();
		await run;
		return { runEndWaitsAfterDispose, promptsAfterDispose, turns };
	} finally {
		release.resolve();
		authStorage.close();
	}
}

it("ends the run of a subagent whose session is disposed while its turn is in flight", async () => {
	const { runEndWaitsAfterDispose, promptsAfterDispose } = await disposeDuringHeldTurn(0);

	expect(runEndWaitsAfterDispose, "the drive kept waiting for the run end of its disposed session").toBeLessThan(
		SPIN_BOUND,
	);
	expect(promptsAfterDispose).toBe(0);
}, 30_000);

it("sends no further yield reminder once the session is disposed during the first one", async () => {
	// The first turn ends without `yield`; the first reminder's turn is the one held and disposed.
	const { runEndWaitsAfterDispose, promptsAfterDispose, turns } = await disposeDuringHeldTurn(1);

	expect(turns, "the held turn was not the first yield reminder's").toBe(2);
	expect(runEndWaitsAfterDispose).toBeLessThan(SPIN_BOUND);
	expect(promptsAfterDispose, "the drive reminded its disposed session to yield").toBe(0);
}, 30_000);

describe("a session disposed during one of the drive's waits", () => {
	const STEPS = ["STEP-ONE", "STEP-TWO", "STEP-THREE"];

	interface Child {
		yield(): void;
		say(text: string): void;
		dispose(): void;
	}

	/**
	 * A fake child that answers each prompt through `answer`. It records each prompt and each session entry with
	 * whether the child was disposed when it arrived; `running` is the job snapshot it reports throughout.
	 */
	function fakeChild(
		answer: (prompt: string, child: Child) => void,
		{ tools = ["read", "yield"], running = [] as { id: string; label?: string }[] } = {},
	) {
		const { emit, subscribe } = sessionEvents();
		const messages: AssistantMessage[] = [];
		const prompts: { text: string; disposed: boolean }[] = [];
		const entries: { customType: string; disposed: boolean }[] = [];
		let disposed = false;
		let yields = 0;
		const child: Child = {
			yield: () => {
				yields += 1;
				emit(
					toolEnd("yield", `yield-${yields}`, "Result submitted.", {
						status: "success",
						data: { report: `report ${yields}` },
					}),
				);
			},
			say: text => {
				const message = assistantStop(text);
				messages.push(message);
				emit({ type: "message_end", message } as AgentSessionEvent);
			},
			dispose: () => {
				disposed = true;
			},
		};
		const session = {
			...childSessionDefaults(tools),
			state: { messages },
			sessionManager: {
				appendSessionInit: () => {},
				appendCustomEntry: (customType: string) => {
					entries.push({ customType, disposed });
				},
			},
			subscribe,
			get isDisposed() {
				return disposed;
			},
			prompt: async (text: string) => {
				prompts.push({ text, disposed });
				answer(text, child);
				return true;
			},
			getLastAssistantMessage: () => messages.at(-1),
			getAsyncJobSnapshot: () => ({ running, recent: [] }),
		};
		mockCreateAgentSession(session as unknown as AgentSession);
		return { prompts, entries, child };
	}

	it("sends no later step once the session is disposed during a step", async () => {
		const harness = fakeChild((_prompt, child) => {
			child.yield();
			child.dispose();
		});
		const send = vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: "Main", outcome: "injected" });

		const result = await runSubprocess(
			executorOptions("disposed-step", { task: STEPS[0], steps: STEPS, outputSchema: {}, parentAgentId: "Main" }),
		);

		expect(harness.prompts).toEqual([{ text: "STEP-ONE", disposed: false }]);
		expect(send, "the drive reported a step of its disposed session").not.toHaveBeenCalled();
		expect(harness.entries.filter(entry => entry.disposed)).toEqual([]);
		expect(result.output).toContain("report 1");
	});

	it("sends no later step once the session is disposed while the step report goes out", async () => {
		const harness = fakeChild((_prompt, child) => child.yield());
		const send = vi.spyOn(IrcBus.global(), "send").mockImplementation(async () => {
			harness.child.dispose();
			return { to: "Main", outcome: "injected" };
		});

		const result = await runSubprocess(
			executorOptions("disposed-report", { task: STEPS[0], steps: STEPS, outputSchema: {}, parentAgentId: "Main" }),
		);

		expect(send).toHaveBeenCalledTimes(1);
		expect(harness.prompts).toEqual([{ text: "STEP-ONE", disposed: false }]);
		// A step recorded as sent after the dispose would be skipped on restore, though it never went out.
		expect(harness.entries.filter(entry => entry.disposed)).toEqual([]);
		expect(result.output).toContain("report 1");
	});

	it("sends no pending-jobs reminder once the session is disposed during a yield reminder", async () => {
		let reminders = 0;
		const harness = fakeChild(
			(prompt, child) => {
				// The task's turn ends without `yield`; the parent disposes the child during the first reminder.
				if (prompt !== "do work" && ++reminders === 1) child.dispose();
				child.say("not done yet");
			},
			{ running: [{ id: "bash-1", label: "sleep 600" }] },
		);

		await runSubprocess(
			executorOptions("disposed-reminder", {
				outputSchema: {},
				settings: Settings.isolated({ "task.pendingJobs": "block" }),
			}),
		);

		expect(harness.prompts[0]).toEqual({ text: "do work", disposed: false });
		expect(harness.prompts).toHaveLength(2);
		expect(harness.prompts.filter(prompt => prompt.disposed)).toEqual([]);
	});
});
