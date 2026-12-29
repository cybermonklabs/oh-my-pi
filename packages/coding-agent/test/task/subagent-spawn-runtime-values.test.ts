import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { isArkSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { liveEffortCeiling } from "@oh-my-pi/pi-coding-agent/task/subagent-session-options";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { persistedSpawnSpec, readSpawnSpec, spawnSpecFromSpawn } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import { taskEffortCeiling } from "@oh-my-pi/pi-coding-agent/task/settings";
import { assertModelFitsTaskEffortCeiling } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { buildOutputValidator } from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";
import { __saveDirsForTests } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";
import { openReviveEnv, taskSpawn } from "./revive-harness";

function recipe(outputSchema: unknown) {
	const agent = { name: "task", description: "test", systemPrompt: "test", source: "bundled" as const };
	return spawnSpecFromSpawn({
		options: { cwd: "/test", outputSchema },
		prompt: {
			id: "Runtime",
			agentSystemPrompt: agent.systemPrompt,
			context: "",
			planReference: "",
			planReferencePath: "",
			worktree: "",
			cwd: "/test",
			structured: true,
			outputSchema,
			outputSchemaOverridesAgent: true,
			pendingJobs: "handoff",
			ircEnabled: false,
		},
		wake: { id: "Runtime", agent, outputSchema, storeMaskCwd: "/test" },
		model: null,
		prewalk: undefined,
		perCallModel: false,
		exclusiveRetryFallbackRole: undefined,
		keepTodo: false,
		settings: { layers: { global: {}, overrides: {}, derived: true }, rootThresholds: undefined },
		mountedToolNames: [],
		customTools: [],
		liveInputs: [],
	});
}

const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;
const metadata = Symbol("typebox-metadata");
const sparse: unknown[] = [];
sparse.length = 1;
const sparseWithExtra = Object.assign(sparse, { extra: "not an array element" });

// Each value crosses a different JSON loss boundary or a distinct cycle/array boundary.
const PROCESS_LOCAL = [
	["callable schema", type({ key: "string" })],
	["symbol metadata", { type: "string", [metadata]: () => "validated" }],
	["own undefined", { type: "string", metadata: { own: undefined } }],
	["bigint", { type: "string", metadata: 1n }],
	["cycle", { type: "string", metadata: cyclic }],
	["date", { type: "string", metadata: new Date("2026-01-01T00:00:00Z") }],
	["map", { type: "string", metadata: new Map([["key", "value"]]) }],
	["non-finite number", { type: "string", metadata: Number.NaN }],
	["negative zero", { type: "number", default: -0 }],
	["sparse array with an extra key", { type: "array", metadata: sparseWithExtra }],
] as const;

describe("spawn recipe runtime values", () => {
	it.each(PROCESS_LOCAL)("records a cold-revive refusal instead of corrupting %s", (_name, schema) => {
		const runtime = recipe(schema);
		const stored = persistedSpawnSpec(runtime);
		const reread = JSON.parse(JSON.stringify(stored));
		expect(reread.processLocal).toEqual(["toolsOutputSchema", "promptOutputSchema", "wakeOutputSchema"]);
		expect(reread.tools).not.toHaveProperty("outputSchema");
		expect(readSpawnSpec({ systemPrompt: [], task: "runtime", tools: [], spawnSpec: reread }).processLocal).toBe(
			true,
		);
	});

	it("rebuilds a task policy ceiling for cold revival without losing its per-model restriction", () => {
		const settings = Settings.isolated({
			"task.maxEffort": Effort.High,
			"task.maxEffortByModel": { restricted: Effort.Low },
		});
		const runtime = recipe({ type: "string" });
		runtime.thinkingLevelCeiling = taskEffortCeiling(settings);
		runtime.taskEffortCeiling = true;
		const stored = persistedSpawnSpec(runtime);
		const parts = readSpawnSpec({ systemPrompt: [], task: "runtime", tools: [], spawnSpec: stored });
		expect(parts.processLocal).toBeUndefined();
		const restricted = Object.assign(createMockModel({ provider: "restricted", reasoning: true }), {
			thinking: { mode: "effort", efforts: [Effort.High] } as const,
		});
		const cold = liveEffortCeiling(parts.thinking?.thinkingLevelCeiling, settings);
		expect(() => assertModelFitsTaskEffortCeiling(restricted, cold)).toThrow("task.maxEffortByModel");
	});

	it("marks exceptional agent, settings and descriptors without invoking unrelated accessors", () => {
		const runtime = recipe({ type: "string" });
		const output = { metadata: cyclic, value: 2n };
		runtime.wake.agent.output = output;
		Object.defineProperty(runtime.wake.agent, "filePath", {
			enumerable: true,
			get() {
				throw new Error("Persistence must not inspect an exceptional agent's accessors");
			},
		});
		runtime.settings = {
			...runtime.settings,
			layers: { ...runtime.settings.layers, overrides: { opaque: new Map([["value", 3n]]) } },
		};
		runtime.tools.customTools = [{ name: "lookup", description: "test", language: "js", parameters: { output } }];
		const stored = persistedSpawnSpec(runtime);
		expect(stored.processLocal).toEqual(["wakeAgent", "settings", "customTools"]);
		expect(stored.wake.agent).not.toHaveProperty("output");
		expect(stored.tools.customTools).toEqual([]);
	});

	it("keeps an ordinary JSON recipe fully cold-revivable, including cwd and pending-job policy", () => {
		const schema = { type: "string", enum: ["accepted"] };
		const runtime = recipe(schema);
		const agent = getBundledAgent("task");
		if (!agent) throw new Error("The bundled task agent is unavailable");
		runtime.wake.agent = agent;
		runtime.prompt.agentSystemPrompt = agent.systemPrompt;
		const stored = persistedSpawnSpec(runtime);
		const parts = readSpawnSpec({ systemPrompt: [], task: "runtime", tools: [], spawnSpec: stored });
		expect(parts.processLocal).toBeUndefined();
		expect(parts.tools?.outputSchema).toEqual(schema);
		expect(parts.prompt).toMatchObject({ cwd: "/test", pendingJobs: "handoff" });
		expect(buildOutputValidator(parts.tools?.outputSchema).validator?.validate("rejected").success).toBe(false);
	});

	it("holds an output schema that the tools, the prompt and the wake share once in the stored record", () => {
		const stored = persistedSpawnSpec(recipe({ type: "string" }));
		expect(stored.tools.outputSchema).toEqual({ type: "string" });
		expect(stored.prompt.outputSchema).toBe(stored.tools.outputSchema);
		expect(stored.wake.outputSchema).toBe(stored.tools.outputSchema);

		const runtime = recipe({ type: "string" });
		runtime.prompt.outputSchema = { type: "number" };
		const separate = persistedSpawnSpec(runtime);
		expect(separate.prompt.outputSchema).toEqual({ type: "number" });
		expect(separate.wake.outputSchema).toBe(separate.tools.outputSchema);
	});
});

it("warm revival keeps callable SDK inputs usable and cold revival refuses their missing runtime values", async () => {
	const env = await openReviveEnv();
	const id = "CallableWarm";
	try {
		const root = env.createLiveParent();
		env.installColdReviver(root);
		env.turns.yieldArguments = { data: { key: "accepted" } };
		await env.spawn(taskSpawn(env, root.toolSession, id, { outputSchema: type({ key: "string" }) }));
		await env.park(id);
		await env.revive(id);
		const schema = env.toolSessionOf(id).outputSchema;
		if (!isArkSchema(schema)) throw new Error("The warm SDK tool session lost its callable schema");
		expect(() => schema.assert({ key: 42 })).toThrow();
		await env.park(id);
		env.dropWarmReviver(id);
		await expect(env.revive(id)).rejects.toThrow("process-local");
	} finally {
		await env.close();
	}
}, 30_000);

describe("first subagent build runtime inputs", () => {
	let restoreDirs: () => void;
	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
	});
	const workspace = useMockWorkspace("@omp-spawn-runtime-", "test/subagent-spawn-runtime-values");
	afterEach(() => restoreDirs());

	it("runs the supplied tool callback and keeps callable schema validation at the first SDK build", async () => {
		const parameterSchema = type({ key: "string" });
		const outputSchema = type({ key: "string" });
		const received: string[] = [];
		const model = createMockModel({
			handler: context => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult" && last.toolName === "yield") return { content: ["done"] };
				if (last?.role === "toolResult" && last.toolName === "runtime_echo") {
					return { content: [{ type: "toolCall", name: "yield", arguments: { data: { key: "done" } } }] };
				}
				return context.tools?.some(tool => tool.name === "runtime_echo")
					? { content: [{ type: "toolCall", name: "runtime_echo", arguments: { key: "accepted" } }] }
					: { content: ["label"] };
			},
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const available = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
		const builds = vi.spyOn(sdkModule, "createAgentSession");
		try {
			const result = await runSubprocess({
				cwd: workspace.join("home", "work"),
				artifactsDir: workspace.join("artifacts"),
				agent: {
					name: "task",
					description: "runtime input regression",
					systemPrompt: "Use the supplied tool and report its result.",
					tools: ["runtime_echo"],
					source: "bundled",
				},
				task: "report the runtime tool result",
				index: 0,
				id: "RuntimeFirst",
				modelOverride: "mock/mock-model",
				authStorage,
				modelRegistry,
				settings: quietWorkerSettings({ "async.enabled": false, "todo.enabled": false }),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
				outputSchema,
				customTools: [
					{
						name: "runtime_echo",
						label: "Runtime echo",
						description: "Returns the supplied key.",
						parameters: parameterSchema,
						loadMode: "essential",
						async execute(_id, args) {
							const { key } = parameterSchema.assert(args);
							received.push(key);
							return { content: [{ type: "text", text: key }] };
						},
					},
				],
			});
			expect(result.exitCode).toBe(0);
			expect(received).toEqual(["accepted"]);
			const schema = builds.mock.calls.find(([options]) => options?.agentId === "RuntimeFirst")?.[0]?.outputSchema;
			if (!isArkSchema(schema)) throw new Error("The first SDK build lost the callable output schema");
			expect(() => schema.assert({ key: 42 })).toThrow();
		} finally {
			authStorage.close();
		}
	}, 30_000);
});
