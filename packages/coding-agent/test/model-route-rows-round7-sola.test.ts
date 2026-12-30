/**
 * Round-7 triage rows for GPT-6.1 Sol's verdict at e23d9142e05363c9b8edf1d611b9b0b828f470bb
 * (findings S1, S3 and S5). Each row runs through a production entry point and loads at both
 * e23d9142 and ba438879.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Context, Effort, type ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import {
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	routeOf,
	routesOf,
	SOL_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round7-sola" });

const DEEPSEEK_ROUTE = "openrouter/deepseek/deepseek-v4-pro";
const MINI_ROUTE = "openai/gpt-4o-mini";

const HELD = {
	modelPatternFallbackRole: "subagent:held",
	modelPatternDefaultFallbackChain: [],
	exclusiveRetryFallbackRole: "subagent:held",
};

const USAGE_AWARE = {
	"retry.modelFallback": true,
	"retry.usageAwareFallback": true,
	"retry.usageReservePolicy": "auto",
};

const TASK_AGENT: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
};

const TASK_SETTINGS = {
	"async.enabled": false,
	"task.batch": true,
	"task.isolation.enabled": false,
	"task.enableLsp": false,
	"task.completionProbe": false,
	"todo.enabled": false,
	"todo.reminders": false,
	"advisor.enabled": false,
	"retry.modelFallback": true,
	"retry.maxDelayMs": 60_000,
};

function usageSpentUntil(resets: Record<string, number>): void {
	vi.spyOn(rows.authStorage.health, "model").mockImplementation(async (_provider, healthOptions) => {
		const resetsAt = healthOptions.modelId === undefined ? undefined : resets[healthOptions.modelId];
		const health: ModelUsageHealth =
			resetsAt !== undefined && Date.now() < resetsAt
				? {
						state: "depleted",
						accounts: [
							{ credentialId: 1, credentialType: "oauth", state: "depleted", resetsAt, remainingFraction: 0.01 },
						],
					}
				: { state: "healthy", accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy" }] };
		return health;
	});
}

/**
 * Starts a parent with `--model A,B`, verifies the parent serves on B, then runs an inheriting task
 * child through the real `task` tool and `runSubprocess` while recording every child provider request.
 */
async function runInheritingTaskChild(options: {
	parentModelPattern: string;
	parentSettings?: Record<string, unknown>;
	answer?: (route: string) => typeof OK | typeof OVERLOADED;
}): Promise<{
	parentRoutes: string[];
	childRoutes: string[];
	dispatched: Array<{ modelOverride: string | string[] | undefined; parentActiveModelPattern: string | undefined }>;
	results: Array<{ exitCode: number; error: string | undefined }>;
}> {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TASK_AGENT], projectAgentsDir: null });
	rows.onCleanup(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	const answerFor = (route: string) => options.answer?.(route) ?? OK;
	const parent = await rows.start(
		{ modelPattern: options.parentModelPattern, toolNames: ["task"] },
		{ ...TASK_SETTINGS, ...options.parentSettings },
		model => answerFor(routeOf(model)),
	);
	await turn(parent.live, "Parent turn");

	const childRequests: RouteRequest[] = [];
	const childCalls: string[] = [];
	const childRecorder = rows.recorder(model => answerFor(routeOf(model)), "agent", {
		requests: childRequests,
		calls: childCalls,
		run: () => 1,
	});
	const realSettingsStream = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slowMode) =>
		realSettingsStream(settings, childRecorder, slowMode),
	);

	const dispatched: Array<{
		modelOverride: string | string[] | undefined;
		parentActiveModelPattern: string | undefined;
	}> = [];
	const results: Array<{ exitCode: number; error: string | undefined }> = [];
	const realRun = executorModule.runSubprocess;
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async execOptions => {
		dispatched.push({
			modelOverride: execOptions.modelOverride,
			parentActiveModelPattern: execOptions.parentActiveModelPattern,
		});
		const result: SingleResult = await realRun(execOptions);
		results.push({ exitCode: result.exitCode, error: result.error });
		return result;
	});

	const taskTool = parent.live.getToolByName("task");
	if (!taskTool) throw new Error("Expected the task tool");
	await taskTool.execute("inherit-child-call", {
		context: "Inspect the target.",
		tasks: [{ agent: "task", name: "Child", task: "Inspect the target and reply ok." }],
	});

	return {
		parentRoutes: routesOf(parent.requests),
		childRoutes: routesOf(childRequests),
		dispatched,
		results,
	};
}

function editToolPropertyNames(context: Context | undefined): string[] {
	const editTool = context?.tools?.find(tool => tool.name === "edit");
	const params = editTool?.parameters as { properties?: Record<string, unknown> } | undefined;
	return Object.keys(params?.properties ?? {}).sort();
}

function lastReadToolResultText(context: Context | undefined): string | undefined {
	const result = context?.messages.findLast(message => message.role === "toolResult" && message.toolName === "read");
	if (!result || result.role !== "toolResult") return undefined;
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map(part => part.text)
		.join("\n");
}

async function captureServingToolSurface(options: {
	requestedRoute: string;
	servingRoute: string;
	fallbackTo?: string;
	fileName: string;
}): Promise<{
	routes: string[];
	editProps: string[];
	readText: string | undefined;
}> {
	const session = await rows.start(
		{ toolNames: ["read", "edit"] },
		{
			"edit.mode": "hashline",
			"retry.modelFallback": true,
			"retry.maxRetries": 0,
			modelRoles: { default: options.requestedRoute },
			"retry.fallbackChains": options.fallbackTo ? { default: [options.fallbackTo] } : {},
		},
		(model, attempt) => {
			const route = routeOf(model);
			if (route !== options.servingRoute) return OVERLOADED;
			if (attempt === 1) {
				return {
					content: [{ type: "toolCall", id: "call-read", name: "read", arguments: { path: options.fileName } }],
					stopReason: "toolUse",
				};
			}
			return { content: ["done"] };
		},
	);
	await turn(session.live, `Read ${options.fileName} and prepare to edit it.`);
	const servingRequests = session.requests.filter(request => request.route === options.servingRoute);
	const followUp = servingRequests.at(-1);
	return {
		routes: routesOf(session.requests),
		editProps: editToolPropertyNames(followUp?.context),
		readText: lastReadToolResultText(followUp?.context),
	};
}

describe("round 7 triage: GPT-6.1 Sol verdict (S1, S3, S5)", () => {
	describe("round 7, verdict finding S1 (preserve the parent's candidates when a child inherits its model)", () => {
		it("round 7, verdict finding S1 (preserve the parent's candidates when a child inherits its model): a parent on [A, B] serving on B while A cools spawns an inheriting child that reaches B", async () => {
			rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + HOUR_MS, "error: 503 Service Unavailable");

			const run = await runInheritingTaskChild({
				parentModelPattern: `${OPUS_ROUTE},${SOL_ROUTE}`,
			});

			expect(run.parentRoutes).toEqual([SOL_ROUTE]);
			expect(run.results).toEqual([{ exitCode: 0, error: undefined }]);
			expect(run.childRoutes).toContain(SOL_ROUTE);
		}, 30_000);

		it("round 7, verdict finding S1 (preserve the parent's candidates when a child inherits its model): base-outcome check when A has no key, parent serves on B and inheriting child reaches B", async () => {
			rows.authStorage.keys.removeRuntime("anthropic");

			const run = await runInheritingTaskChild({
				parentModelPattern: `${OPUS_ROUTE},${SOL_ROUTE}`,
			});

			expect(run.parentRoutes).toEqual([SOL_ROUTE]);
			expect(run.results).toEqual([{ exitCode: 0, error: undefined }]);
			expect(run.childRoutes).toContain(SOL_ROUTE);
		}, 30_000);

		it("round 7, verdict finding S1 (preserve the parent's candidates when a child inherits its model): base-outcome check when A's usage is spent past retry.maxDelayMs, parent serves on B and inheriting child reaches B", async () => {
			usageSpentUntil({ "claude-opus-5-5": Date.now() + HOUR_MS });

			const run = await runInheritingTaskChild({
				parentModelPattern: `${OPUS_ROUTE},${SOL_ROUTE}`,
				parentSettings: USAGE_AWARE,
			});

			expect(run.parentRoutes).toEqual([SOL_ROUTE]);
			expect(run.results).toEqual([{ exitCode: 0, error: undefined }]);
			expect(run.childRoutes).toContain(SOL_ROUTE);
		}, 30_000);
	});

	describe("round 7, verdict finding S3 (use the serving model for edit and file-display formats)", () => {
		it("round 7, verdict finding S3 (use the serving model for edit and file-display formats): requesting Sol with hashline editing while an outage routes the run to DeepSeek sends DeepSeek replace edit schema and plain read output", async () => {
			const fileName = "s3-sol-to-deepseek.txt";
			fs.writeFileSync(path.join(rows.dir, fileName), "alpha\nbeta\ngamma\n");

			const directDeepSeek = await captureServingToolSurface({
				requestedRoute: DEEPSEEK_ROUTE,
				servingRoute: DEEPSEEK_ROUTE,
				fileName,
			});
			expect(directDeepSeek.editProps).toContain("old_string");

			rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS, "error: 503 Service Unavailable");
			const routedToDeepSeek = await captureServingToolSurface({
				requestedRoute: SOL_ROUTE,
				servingRoute: DEEPSEEK_ROUTE,
				fallbackTo: DEEPSEEK_ROUTE,
				fileName,
			});

			expect(routedToDeepSeek.routes).toContain(DEEPSEEK_ROUTE);
			expect(routedToDeepSeek.editProps).toEqual(directDeepSeek.editProps);
			expect(routedToDeepSeek.readText).toBe(directDeepSeek.readText);
		});

		it("round 7, verdict finding S3 (use the serving model for edit and file-display formats): requesting DeepSeek with hashline editing while an outage routes the run to Sol sends Sol hashline edit schema and anchored read output", async () => {
			const fileName = "s3-deepseek-to-sol.txt";
			fs.writeFileSync(path.join(rows.dir, fileName), "alpha\nbeta\ngamma\n");

			const directSol = await captureServingToolSurface({
				requestedRoute: SOL_ROUTE,
				servingRoute: SOL_ROUTE,
				fileName,
			});
			expect(directSol.editProps).toContain("input");
			expect(directSol.editProps).not.toContain("old_string");

			rows.registry.suppressSelector(DEEPSEEK_ROUTE, Date.now() + HOUR_MS, "error: 503 Service Unavailable");
			const routedToSol = await captureServingToolSurface({
				requestedRoute: DEEPSEEK_ROUTE,
				servingRoute: SOL_ROUTE,
				fallbackTo: SOL_ROUTE,
				fileName,
			});

			expect(routedToSol.routes).toContain(SOL_ROUTE);
			expect(routedToSol.editProps).toEqual(directSol.editProps);
			expect(routedToSol.readText).toBe(directSol.readText);
		});
	});

	it("round 7, verdict finding S5 (apply the effort cap to the requested route too): a held list [DeepSeek V4 Pro, GPT-4o Mini] capped at low never sends to DeepSeek even once its key resolves", async () => {
		expect(modelSupportsEffortCeiling(rows.model("openrouter", "deepseek/deepseek-v4-pro"), Effort.Low)).toBe(false);

		let deepseekKeyWorks = false;
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) =>
			!deepseekKeyWorks && routeOf(model) === DEEPSEEK_ROUTE
				? Promise.resolve(undefined)
				: getApiKey(model, ...rest),
		);

		const { live, requests, calls } = await rows.start({
			modelPattern: [DEEPSEEK_ROUTE, MINI_ROUTE],
			thinkingLevel: "low",
			thinkingLevelCeiling: "low",
			...HELD,
		});

		await turn(live, "DeepSeek key resolves to nothing");
		expect(routesOf(requests)).toEqual([MINI_ROUTE]);

		deepseekKeyWorks = true;
		await turn(live, "DeepSeek key works now, still capped at low");

		expect(routesOf(requests)).toEqual([MINI_ROUTE, MINI_ROUTE]);
		expect(calls.filter(route => route === DEEPSEEK_ROUTE)).toEqual([]);
	});
});
