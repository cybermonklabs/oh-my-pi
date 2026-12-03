/**
 * The task rows of LINUX-2309's `c-member-tests` on what a task spawn makes the requested model: a subagent's
 * spawn (`runSubprocess`, as the task tool starts one), then a later run of the same subagent
 * (`runSubagentFollowUpTurn`, as a follow-up message starts one), over mock models each of whose keys a row sets:
 * one that works, a configured one that resolves to none, or none configured at all.
 *
 * Like `model-route-rows.ts`, this file uses only interfaces every commit the rows run at has.
 */
import { vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { CyberPolicyClosure } from "@oh-my-pi/pi-coding-agent/session/cyber-policy-closure";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { readSpawnSpec } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";

/**
 * A mock model of a task row (`provider/id`) and its key: `working`; `unusable`, configured but resolving to none;
 * or `none`, no credential configured for its provider at all (it is in the catalog, not among the models with
 * configured auth).
 */
export interface TaskRowModel {
	provider: string;
	id: string;
	key: "working" | "unusable" | "none";
}

/** One run of the subagent: its result and the routes (`provider/id`) its requests went to, in order. */
export interface TaskRowRun {
	exitCode: number;
	error: string | undefined;
	requests: string[];
}

/** A subagent's spawn, what it saved, and its later run. */
export interface TaskSpawnAndLaterRun {
	spawn: TaskRowRun;
	/** The requested model the spawn spec of the child's `session_init` stores for a revive (`provider/id`). */
	spawnSpecModel: string | null | undefined;
	/** The model the child's transcript saves as its default (`provider/id`). */
	savedDefault: string | undefined;
	/** The run after the spawn's, once each of `workingLater` has a key that works. */
	later: TaskRowRun;
}

const routeOfMock = (model: Pick<Model, "provider" | "id">): string => `${model.provider}/${model.id}`;

/**
 * Spawns a task subagent on `modelOverride` (a list names its candidates) over `models`, then, once each model of
 * `workingLater` (by route) has a key that works, runs it once more. Every request is answered. The mock API is
 * the one `useRouteRows` registers for the calling file.
 */
export async function spawnTaskThenRunAgain(options: {
	modelOverride: string | string[];
	models: readonly TaskRowModel[];
	workingLater: readonly string[];
	/** Settings beside the harness's own. */
	settings?: Record<string, unknown>;
}): Promise<TaskSpawnAndLaterRun> {
	const envKeys = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
	const setEnv = (key: string, value: string | undefined): void => {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
		} else {
			process.env[key] = value;
			Bun.env[key] = value;
		}
	};
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-model-route-rows-startup-"));
	const home = path.join(root, "home");
	const cwd = path.join(home, "work");
	await fsp.mkdir(cwd, { recursive: true });
	setEnv("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const authStorage = createInMemoryAuthStorage();
	const setKey = (provider: string): void => authStorage.keys.setRuntime(provider, `${provider}-test-key`);
	for (const model of options.models) if (model.key !== "none") setKey(model.provider);
	const modelRegistry = new ModelRegistry(authStorage);
	const requests: string[] = [];
	const mocks: MockModel[] = options.models.map(model =>
		createMockModel({
			provider: model.provider,
			id: model.id,
			handler: () => {
				requests.push(routeOfMock(model));
				return { content: [`done by ${routeOfMock(model)}`] };
			},
		}),
	);
	// The catalog holds every mock; the models with configured auth, those whose provider has a key.
	const catalogAll = modelRegistry.getAll.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(kind => [...mocks, ...catalogAll(kind)]);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [
		...mocks.filter(mock => modelRegistry.hasConfiguredAuth(mock)),
		...catalogAvailable(kind),
	]);
	const catalogFind = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation(
		(provider, id) =>
			mocks.find(mock => mock.provider === provider && mock.id === id) ?? catalogFind(provider, id),
	);
	const unusable = new Set(options.models.filter(model => model.key === "unusable").map(routeOfMock));
	const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, sessionId, keyOptions) =>
		unusable.has(routeOfMock(model)) ? Promise.resolve(undefined) : getApiKey(model, sessionId, keyOptions),
	);
	const agent = { name: "task", description: "test", systemPrompt: "test", source: "bundled" as const };
	const id = "Reviewer";
	// The child's transcript: `<artifactsDir>/<id>.jsonl` (without an artifacts directory the child keeps none).
	const artifactsDir = path.join(root, "artifacts");
	await fsp.mkdir(artifactsDir, { recursive: true });
	const sessionFile = path.join(artifactsDir, `${id}.jsonl`);
	try {
		const spawned = await runSubprocess({
			cwd,
			agent,
			task: "Review the change and report.",
			index: 0,
			id,
			modelOverride: options.modelOverride,
			parentAgentId: MAIN_AGENT_ID,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				// No idle timer: the subagent stays live for its later run.
				"task.agentIdleTtlMs": 0,
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				...options.settings,
			}),
			cyberPolicyClosure: new CyberPolicyClosure(),
			artifactsDir,
			structured: false,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		const spawn: TaskRowRun = { exitCode: spawned.exitCode, error: spawned.error, requests: [...requests] };
		const init = fs.existsSync(sessionFile) ? (await SessionManager.peekSessionInit(sessionFile))?.init : undefined;
		const spawnSpecModel = init ? readSpawnSpec(init).model?.model : undefined;

		for (const route of options.workingLater) {
			unusable.delete(route);
			const model = options.models.find(candidate => routeOfMock(candidate) === route);
			if (model?.key === "none") setKey(model.provider);
		}
		const before = requests.length;
		let later: TaskRowRun;
		try {
			const result = await runSubagentFollowUpTurn({
				id,
				agent,
				message: "Report once more.",
				structured: false,
				storeMaskCwd: cwd,
			});
			later = { exitCode: result.exitCode, error: result.error, requests: requests.slice(before) };
		} catch (error) {
			later = { exitCode: -1, error: String(error), requests: requests.slice(before) };
		}

		await AgentLifecycleManager.global().dispose();
		const savedDefault = fs.existsSync(sessionFile)
			? (await SessionManager.open(sessionFile)).buildSessionContext().models.default
			: undefined;
		return { spawn, spawnSpecModel, savedDefault, later };
	} finally {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		for (const key of envKeys) setEnv(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		authStorage.close();
		await removeWithRetries(root);
	}
}
