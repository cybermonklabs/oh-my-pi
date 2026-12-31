/**
 * A run's caller gives the executor a release hook (`onRelease`) for what it holds for the agent, such as a
 * temporary transcript. The executor's own run says when that hook stops being the caller's to call
 * (`onReleaseAdopted`): when the lifecycle adopts the agent with it, and when the run has called it itself.
 * Without that word the caller's run end cannot tell its own adopted agent from another run's agent of the
 * same id, so it either removes a parked agent's transcript or keeps a refused run's lease forever.
 */
import { expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "ReleaseHookHandoff";
const MOCK_API_SOURCE = "test/subagent-release-hook-handoff";

const workspace = useMockWorkspace("omp-release-hook-handoff-", MOCK_API_SOURCE);

/** Runs `AGENT_ID` to its end on this thread and records the order in which its two hooks are called. */
async function runWithHooks(keepAlive: boolean): Promise<string[]> {
	const calls: string[] = [];
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const mock = createMockModel({
		handler: context =>
			(context.tools ?? []).some(tool => tool.name === "yield")
				? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
				: { content: ["label"] },
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	const availableSpy = vi
		.spyOn(modelRegistry, "getAvailable")
		.mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	try {
		const result = await runSubprocess({
			cwd: workspace.join("home", "work"),
			artifactsDir: workspace.join("artifacts"),
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({ "todo.enabled": false, modelRoles: { default: "mock/mock-model" } }),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			keepAlive,
			onRelease: async () => {
				calls.push("released");
			},
			onReleaseAdopted: () => {
				calls.push("handed over");
			},
		});
		expect(result.exitCode).toBe(0);
		return calls;
	} finally {
		mock.reset();
		availableSpy.mockRestore();
		authStorage.close();
	}
}

it("says the lifecycle took the release hook when the run keeps its agent, and the lifecycle calls it", async () => {
	const calls = await runWithHooks(true);

	expect(AgentLifecycleManager.global().has(AGENT_ID)).toBe(true);
	expect(calls).toEqual(["handed over"]);

	expect(await AgentLifecycleManager.global().release(AGENT_ID)).toBe(true);
	expect(calls).toEqual(["handed over", "released"]);
}, 30_000);

it("says the release hook is done with when the run does not keep its agent and calls it itself", async () => {
	const calls = await runWithHooks(false);

	expect(AgentLifecycleManager.global().has(AGENT_ID)).toBe(false);
	expect(calls).toEqual(["handed over", "released"]);
}, 30_000);
