/**
 * A subagent whose session is disposed while the task executor still drives its run (its parent's teardown, a
 * release of the agent) ends that run: `runSubprocess` returns, and the drive neither waits on nor prompts the
 * disposed session again. A drive that kept looping there would await only promises that already settled, so no
 * timer or I/O callback of the process would run again: the test counts the drive's waits instead of timing them.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __saveDirsForTests } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "DisposedMidRun";
/** A drive that stopped makes no wait on its disposed session's run end; a spinning one reaches this many at once. */
const SPIN_BOUND = 100;

let restoreDirs: () => void;
beforeEach(() => {
	restoreDirs = __saveDirsForTests();
});
const workspace = useMockWorkspace("@omp-disposed-run-", "test/executor-disposed-session");
afterEach(() => restoreDirs());

it("ends the run of a subagent whose session is disposed while its turn is in flight", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const model = createMockModel({
		handler: context =>
			context.tools?.some(tool => tool.name === "hold")
				? { content: [{ type: "toolCall", name: "hold", arguments: {} }] }
				: { content: ["label"] },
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
			settings: quietWorkerSettings({ "async.enabled": false, "todo.enabled": false }),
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
			if (child.isDisposed) promptsAfterDispose++;
			return prompt(text, options);
		});

		await child.dispose();
		await run;

		expect(runEndWaitsAfterDispose, "the drive kept waiting for the run end of its disposed session").toBeLessThan(
			SPIN_BOUND,
		);
		expect(promptsAfterDispose).toBe(0);
	} finally {
		release.resolve();
		authStorage.close();
	}
}, 30_000);
