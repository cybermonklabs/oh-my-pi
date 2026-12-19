/**
 * The rows of LINUX-2309's `c-member-tests` for the sixth review of the member (9aa51ddd, comment 95153588) on
 * what startup, a task spawn and a headless resume make the requested model: findings 5 and 8, and the review's
 * note on child inheritance. A is the requested model and B another route. Each row runs through a production
 * entry point (`createAgentSession`, `runSubprocess` and a follow-up turn, the task tool as the model calls it)
 * and fails at 9aa51ddd for the reason its finding gives.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	OPUS_ROUTE,
	reopen,
	requestedOf,
	routeOf,
	routesOf,
	SOL_ROUTE,
	settle,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { spawnTaskThenRunAgain } from "./helpers/model-route-rows-startup";

const rows = useRouteRows({ name: "model-route-rows-round6-startup" });

const requestedRoute = (live: AgentSession) => {
	const requested = requestedOf(live);
	return requested && routeOf(requested);
};

/** A file-backed session manager in a directory removed after the test. */
function fileSession(name: string): SessionManager {
	const dir = TempDir.createSync(`@pi-model-route-rows-r6-${name}-`);
	rows.onCleanup(() => dir.removeSync());
	return SessionManager.create(dir.path(), dir.path());
}

/** A provider an extension registers with a /login flow no one has used: its model is in the catalog, keyless. */
const LATE_PROVIDER = "route-rows-late";
const LATE_ROUTE = `${LATE_PROVIDER}/late-model`;
const lateProvider: ExtensionFactory = pi => {
	pi.registerProvider(LATE_PROVIDER, {
		baseUrl: "https://route-rows-late.example.com/v1",
		api: "openai-completions",
		oauth: { name: "Route rows late provider", login: async () => "route-rows-late-key" },
		models: [
			{
				id: "late-model",
				name: "Late Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 8_192,
			},
		],
	});
};

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
};

function subprocessResult(id: string): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "Inspect the target.",
		assignment: "Inspect the target.",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

describe("c-member-tests rows: review round 6, startup", () => {
	it("round 6, finding 5 (keep the declared primary at default-role and task startup): a default role A without a key whose chain names keyed B starts requesting A, serves on B, goes to A once A has a key, and saves A", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const { live, requests, sessionManager } = await rows.start(
			{ sessionManager: fileSession("f5-default") },
			{
				modelRoles: { default: OPUS_ROUTE },
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [SOL_ROUTE] },
			},
		);

		await turn(live, "A has no key");
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		rows.authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		await turn(live, "A has a key now");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		expect(requestedRoute(live)).toBe(OPUS_ROUTE);
		expect((await reopen(sessionManager)).buildSessionContext().models.default).toBe(OPUS_ROUTE);
	});

	it("round 6, finding 5 (keep the declared primary at default-role and task startup): a task on [A, B] on two providers, with no credential configured for A, saves A, serves on B, and goes to A once A has a key", async () => {
		const run = await spawnTaskThenRunAgain({
			modelOverride: ["mock-a/route-a", "mock/route-b"],
			models: [
				{ provider: "mock-a", id: "route-a", key: "none" },
				{ provider: "mock", id: "route-b", key: "working" },
			],
			workingLater: ["mock-a/route-a"],
		});

		expect(run.spawn).toEqual({ exitCode: 0, error: undefined, requests: ["mock/route-b"] });
		expect({ spawnSpecModel: run.spawnSpecModel, savedDefault: run.savedDefault }).toEqual({
			spawnSpecModel: "mock-a/route-a",
			savedDefault: "mock-a/route-a",
		});
		expect(run.later).toEqual({ exitCode: 0, error: undefined, requests: ["mock-a/route-a"] });
	}, 30_000);

	it("round 6, finding 8 (re-resolve a saved list primary after discovery): a session saved on [A, B] whose keyless A an extension's provider registers resumes headless on a fresh registry, asks for A and serves on B", async () => {
		// A fresh registry for each start: one the first start populated already holds A before the extension runs.
		const freshRegistry = () => new ModelRegistry(rows.authStorage, path.join(rows.dir, "models.yml"));
		const first = await rows.start({
			modelRegistry: freshRegistry(),
			extensions: [lateProvider],
			modelPattern: `${LATE_ROUTE},${SOL_ROUTE}`,
			sessionManager: fileSession("f8"),
		});
		await turn(first.live, "A has no key");
		expect(routesOf(first.requests)).toEqual([SOL_ROUTE]);
		expect(requestedRoute(first.live)).toBe(LATE_ROUTE);

		const resumed = await settle(
			rows.start({
				modelRegistry: freshRegistry(),
				extensions: [lateProvider],
				sessionManager: await reopen(first.sessionManager),
			}),
		);
		expect(resumed.error).toBeUndefined();
		await turn(resumed.value!.live, "After the restart");

		expect(routesOf(resumed.value!.requests)).toEqual([SOL_ROUTE]);
		expect(requestedRoute(resumed.value!.live)).toBe(LATE_ROUTE);
	});

	it("round 6, review note on child inheritance (a child inherits the requested model with its @upstream pin): a task the model starts from a session requesting GLM@cerebras hands the child GLM@cerebras", async () => {
		const cerebras = "openrouter/z-ai/glm-4.7@cerebras";
		const cerebrasModel = parseModelPattern(cerebras, rows.registry.getAll()).model;
		if (!cerebrasModel) throw new Error("Expected the routed GLM model to resolve");
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return subprocessResult(options.id ?? "task");
		});
		rows.onCleanup(() => {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		});
		const { live } = await rows.start(
			{ model: cerebrasModel, toolNames: ["task"] },
			{ "async.enabled": false, "task.batch": true, "task.isolation.enabled": false, "todo.enabled": false },
		);
		const task = live.getToolByName("task");
		if (!task) throw new Error("Expected the task tool");

		await task.execute("inherit-call", {
			context: "Check the target.",
			tasks: [{ agent: "task", name: "Child", task: "Inspect the target." }],
		});

		expect(
			dispatched.map(options => ({ parent: options.parentActiveModelPattern, model: options.modelOverride })),
		).toEqual([{ parent: cerebras, model: [cerebras] }]);
	});
});
