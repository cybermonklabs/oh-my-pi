/**
 * A subagent whose requested model does not resolve starts with no model. An inherited
 * extension may still give it one at `session_start`; only a subagent left with no model after
 * startup fails, and it fails with the SDK's reason. The same holds for a list whose later model
 * was refused as another provider's flat id, also when an earlier model the catalog lacks has an
 * empty `retry.fallbackChains` entry, and for a model the catalog lacks whose fallback chain asked
 * for a match refused that way; the reason then names the chain entry as configured, under the key
 * it is written under, or the role model that heads the chain.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { withoutAmbientCredentials } from "../helpers/ambient-credentials";

const MOCK_API_SOURCE = "test/subagent-start-hook-model";
const UNRESOLVED = "openai/gpt-planted-unserved-9";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
let savedEnv: Record<string, string | undefined> = {};
let root: string;

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-start-hook-model-"));
	const home = path.join(root, "home");
	await fs.mkdir(path.join(home, "work"), { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

interface SpawnInputs {
	modelOverride?: string | string[];
	/**
	 * The models the agent's own definition names (`AgentDefinition.model`). With it the spawn passes no
	 * `modelOverride` unless one is given, as `runSubprocess` called with an agent's frontmatter model does.
	 */
	agentModel?: string[];
	/** Key the bundled `openai` provider, so a match on another provider's flat id is a refused swap. */
	openaiKey?: boolean;
	settings?: Parameters<typeof Settings.isolated>[0];
	/** The parent's active model, which a spawn whose own patterns match nothing runs on instead. */
	parentActiveModelPattern?: string;
}

async function runWithStartHook(
	hook: ((pi: Parameters<ExtensionFactory>[0], mock: Model) => void) | undefined,
	spawn: SpawnInputs = {},
) {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	if (spawn.openaiKey) authStorage.keys.setRuntime("openai", "openai-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let requests = 0;
	const mock = createMockModel({
		handler: context => {
			// The spawn's label request (`generateTaskLabel`) carries no `yield` tool: it is no turn of the run, so it
			// gets text and is not counted.
			if (!(context.tools ?? []).some(tool => tool.name === "yield")) return { content: ["label"] };
			requests += 1;
			return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	try {
		const result = await runSubprocess({
			cwd: path.join(root, "home", "work"),
			artifactsDir: path.join(root, "artifacts"),
			agent: {
				name: "task",
				description: "test",
				systemPrompt: "test",
				source: "bundled",
				...(spawn.agentModel ? { model: spawn.agentModel } : {}),
			},
			// A run reports through `yield` only where it has an output schema; the run's turns are told apart from
			// the label request by that tool.
			outputSchema: {},
			task: "work",
			index: 0,
			id: "StartHook",
			modelOverride: spawn.agentModel ? spawn.modelOverride : (spawn.modelOverride ?? UNRESOLVED),
			parentAgentId: MAIN_AGENT_ID,
			parentActiveModelPattern: spawn.parentActiveModelPattern,
			authStorage,
			modelRegistry,
			preloadedPreparedExtensions: hook
				? [{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: pi => hook(pi, mock), error: null }]
				: [],
			settings: Settings.isolated({
				"task.agentIdleTtlMs": 0,
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				...spawn.settings,
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		return { result, requests };
	} finally {
		authStorage.close();
	}
}

it("runs a subagent whose session_start handler gives it a model", async () => {
	let selected: boolean | undefined;
	const { result, requests } = await runWithStartHook((pi, mock) => {
		pi.on("session_start", async () => {
			selected = await pi.setModel(mock);
		});
	});
	expect([selected, result.exitCode, requests]).toEqual([true, 0, 1]);
}, 30_000);

it("fails a subagent left with no model after startup with the SDK's reason", async () => {
	const { result } = await runWithStartHook(undefined);
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`"${UNRESOLVED}" not found`);
}, 30_000);

/** A kilo row whose id is `openai/<id>` for an id the bundled `openai` catalog lacks: another provider's flat id. */
function flatOpenaiId(): string {
	const flat = getBundledModels("kilo").find(
		candidate => candidate.id.startsWith("openai/") && !getBundledModel("openai", candidate.id.slice(7) as never),
	);
	if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
	return flat.id;
}

// Refusing another provider's copy must not skip the chain of the model the spawn asked for.
it("starts a spawn on the requested model's chain entry when its only match is refused", async () => {
	// The harness's mock model, by the selector a chain entry names it with.
	const probe = createMockModel({ handler: () => ({}) });
	const entry = `${probe.provider}/${probe.id}`;
	const flat = flatOpenaiId();
	const { result, requests } = await withoutAmbientCredentials(() =>
		runWithStartHook(undefined, {
			modelOverride: [flat],
			openaiKey: true,
			settings: { "retry.fallbackChains": { [flat]: [entry] } },
		}),
	);
	// One request, served by the chain entry: the refused kilo copy has no handler and answers none.
	expect([result.exitCode, requests]).toEqual([0, 1]);
}, 30_000);

it("reports a spawn served by its requested model's chain entry as a fallback", async () => {
	const probe = createMockModel({ handler: () => ({}) });
	const entry = `${probe.provider}/${probe.id}`;
	const flat = flatOpenaiId();
	const { result } = await withoutAmbientCredentials(() =>
		runWithStartHook(undefined, {
			modelOverride: [flat],
			openaiKey: true,
			settings: { "retry.fallbackChains": { [flat]: [entry] } },
		}),
	);
	expect([result.exitCode, result.resolvedModelIsFallback, result.resolvedModel?.startsWith(entry)]).toEqual([
		0,
		true,
		true,
	]);
}, 30_000);

it("tells the parent that its chain entry served in place of the requested model", async () => {
	const probe = createMockModel({ handler: () => ({}) });
	const entry = `${probe.provider}/${probe.id}`;
	const flat = flatOpenaiId();
	const { result } = await withoutAmbientCredentials(() =>
		runWithStartHook(undefined, {
			modelOverride: [flat],
			openaiKey: true,
			settings: { "retry.fallbackChains": { [flat]: [entry] } },
		}),
	);
	const summary = formatTaskResultSummary(result, { totalDurationMs: 0 });
	// The whole notice: the cause, that `openai` does not list the id, then the copy and its provider's missing
	// credentials, and the chain that served; no hint to add that copy's credentials, since the chain served.
	const notice = new RegExp(
		`^Model "${RegExp.escape(flat)}" not started: openai does not list it, and (\\S+)/${RegExp.escape(flat)} matched but \\1 has no credentials; served by its retry\\.fallbackChains entry$`,
	);
	expect([result.exitCode, result.modelNotice]).toEqual([0, expect.stringMatching(notice)]);
	expect(summary).toContain(`<model-notice>${result.modelNotice}</model-notice>`);
}, 30_000);

it("adds no model notice for a spawn that runs on the model it asked for", async () => {
	// The control: the harness's mock model, asked for by name.
	const probe = createMockModel({ handler: () => ({}) });
	const { result } = await runWithStartHook(undefined, { modelOverride: [`${probe.provider}/${probe.id}`] });
	expect([result.exitCode, result.modelNotice]).toEqual([0, undefined]);
	expect(formatTaskResultSummary(result, { totalDurationMs: 0 })).not.toContain("<model-notice>");
}, 30_000);

/**
 * The list `[UNRESOLVED, openai/<id>]` with `openai` keyed and no other provider keyed: the catalog lacks the first
 * model, whose `retry.fallbackChains` entry is empty, and the second matches only another provider's flat id, a
 * refused swap.
 */
function runMixedList(hook: Parameters<typeof runWithStartHook>[0]) {
	return withoutAmbientCredentials(() =>
		runWithStartHook(hook, {
			modelOverride: [UNRESOLVED, flatOpenaiId()],
			openaiKey: true,
			settings: { "retry.fallbackChains": { [UNRESOLVED]: [] } },
		}),
	);
}

it("runs a subagent whose list had a refused swap beside an empty chain once its session_start handler gives it a model", async () => {
	let selected: boolean | undefined;
	const { result, requests } = await runMixedList((pi, mock) => {
		pi.on("session_start", async () => {
			selected = await pi.setModel(mock);
		});
	});
	expect([selected, result.exitCode, requests]).toEqual([true, 0, 1]);
}, 30_000);

it("fails a subagent whose list had a refused swap beside an empty chain, naming the refused match", async () => {
	const { result } = await runMixedList(undefined);
	expect(result.exitCode).not.toBe(0);
	// The refused match came from a pattern the spawn requested, so the message names no part of a fallback chain.
	expect(result.error).toContain(`${flatOpenaiId()} matched but `);
	expect(result.error).not.toContain("fallback chain entry");
	expect(result.error).not.toContain("model role");
}, 30_000);

/**
 * The spawn `[UNRESOLVED]` with `openai` keyed and no other provider keyed: the catalog lacks the model, and its own
 * `retry.fallbackChains` entry `openai/<id>` matches only another provider's flat id, a refused swap.
 */
function runRefusedChainEntry(hook: Parameters<typeof runWithStartHook>[0]) {
	return withoutAmbientCredentials(() =>
		runWithStartHook(hook, {
			modelOverride: [UNRESOLVED],
			openaiKey: true,
			settings: { "retry.fallbackChains": { [UNRESOLVED]: [flatOpenaiId()] } },
		}),
	);
}

it("runs a subagent whose chain entry had a refused swap once its session_start handler gives it a model", async () => {
	let selected: boolean | undefined;
	const { result, requests } = await runRefusedChainEntry((pi, mock) => {
		pi.on("session_start", async () => {
			selected = await pi.setModel(mock);
		});
	});
	expect([selected, result.exitCode, requests]).toEqual([true, 0, 1]);
}, 30_000);

it("fails a subagent whose chain entry had a refused swap, naming the entry and the match it was refused on", async () => {
	const flat = flatOpenaiId();
	const { result } = await runRefusedChainEntry(undefined);
	expect(result.exitCode).not.toBe(0);
	const named = flat.slice(0, flat.indexOf("/"));
	expect(result.error).toContain(
		`Model "${UNRESOLVED}" not found: ${named} does not list it, and fallback chain entry "${flat}" of "${UNRESOLVED}" matched `,
	);
	expect(result.error).toContain(`/${flat} but `);
	expect(result.error).toMatch(
		/ but (\S+) has no credentials \(to use that copy, add \1's credentials and select it by that name\)/,
	);
}, 30_000);

/** Runs `spawn` with no `session_start` handler, `openai` keyed and no other provider keyed. */
function runKeyedOpenai(spawn: Pick<SpawnInputs, "modelOverride" | "settings">) {
	return withoutAmbientCredentials(() => runWithStartHook(undefined, { ...spawn, openaiKey: true }));
}

it("names a role's model, not a chain entry, when the refused match is the model that heads the role's chain", async () => {
	// The catalog lacks the spawn's model, so it takes the `default` chain, which `modelRoles.default` heads.
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: {
			modelRoles: { default: flat },
			"retry.fallbackChains": { default: ["openai/gpt-planted-unserved-7"] },
		},
	});
	expect(result.exitCode).not.toBe(0);
	const named = flat.slice(0, flat.indexOf("/"));
	expect(result.error).toContain(
		`Model "${UNRESOLVED}" not found: ${named} does not list it, and model role "default" ("${flat}") matched `,
	);
	expect(result.error).toContain(`/${flat} but `);
	expect(result.error).not.toContain("fallback chain entry");
}, 30_000);

it("names the default chain for a role that takes it, as the key the entry is written under", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: "@smol",
		settings: { modelRoles: { smol: UNRESOLVED }, "retry.fallbackChains": { default: [flat] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`does not list it, and fallback chain entry "${flat}" of "default" matched `);
}, 30_000);

it("names a role's own chain, not the default chain beside it, as the key the entry is written under", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: "@smol",
		settings: {
			modelRoles: { smol: UNRESOLVED },
			"retry.fallbackChains": { smol: [flat], default: ["openai/gpt-planted-unserved-7"] },
		},
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`does not list it, and fallback chain entry "${flat}" of "smol" matched `);
}, 30_000);

it("names a wildcard chain entry as configured, with the model it expanded to", async () => {
	const flat = flatOpenaiId();
	const requested = `anthropic/${flat.slice("openai/".length)}`;
	const { result } = await runKeyedOpenai({
		modelOverride: [requested],
		settings: { "retry.fallbackChains": { [requested]: ["openai/*"] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(
		`does not list it, and fallback chain entry "openai/*" (${flat}) of "${requested}" matched `,
	);
}, 30_000);

/**
 * Spawns an agent whose own definition names `agentModel`, with no `modelOverride`, `openai` keyed, and reports the
 * model the session started on. Where it started on another model than the harness's mock, the `session_start`
 * handler gives it the mock, so no request leaves the process whatever model startup chose.
 */
async function startOfAgentModel(agentModel: string[], settings: SpawnInputs["settings"]) {
	let started: string | undefined;
	const { result } = await withoutAmbientCredentials(() =>
		runWithStartHook(
			(pi, mock) => {
				pi.on("session_start", async (_event, ctx) => {
					started = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
					if (ctx.model && ctx.model.provider !== mock.provider) await pi.setModel(mock);
				});
			},
			{ agentModel, openaiKey: true, settings },
		),
	);
	return { started, result };
}

it("starts an agent whose own model is a refused copy on that model's chain entry", async () => {
	const probe = createMockModel({ handler: () => ({}) });
	const entry = `${probe.provider}/${probe.id}`;
	const flat = flatOpenaiId();
	const { started, result } = await startOfAgentModel([flat], { "retry.fallbackChains": { [flat]: [entry] } });
	expect([started, result.exitCode]).toEqual([entry, 0]);
}, 30_000);

it("refuses an agent whose own model the catalog lacks, rather than starting on another model", async () => {
	const { started, result } = await startOfAgentModel([UNRESOLVED], {});
	expect([started, result.exitCode === 0]).toEqual([undefined, false]);
	expect(result.error).toContain(`"${UNRESOLVED}" not found`);
}, 30_000);

it("starts an agent on its own model where that model resolves", async () => {
	// The control: the harness's mock model, named by the agent's definition.
	const probe = createMockModel({ handler: () => ({}) });
	const entry = `${probe.provider}/${probe.id}`;
	const { started, result } = await startOfAgentModel([entry], {});
	expect([started, result.exitCode]).toEqual([entry, 0]);
}, 30_000);

/**
 * Spawns `spawn` with the harness's mock as the parent's active model, `openai` keyed, and reports the model the
 * session started on. A session started on another model than the mock gets the mock at `session_start`, so no
 * request leaves the process.
 */
async function startWithParent(spawn: Pick<SpawnInputs, "modelOverride" | "agentModel" | "settings">) {
	const probe = createMockModel({ handler: () => ({}) });
	const parent = `${probe.provider}/${probe.id}`;
	let started: string | undefined;
	const { result } = await withoutAmbientCredentials(() =>
		runWithStartHook(
			(pi, mock) => {
				pi.on("session_start", async (_event, ctx) => {
					started = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
					if (ctx.model && ctx.model.provider !== mock.provider) await pi.setModel(mock);
				});
			},
			{ ...spawn, openaiKey: true, parentActiveModelPattern: parent },
		),
	);
	return { parent, started, result };
}

// If these regress, a refused selector, or a model only the agent's definition names, starts on the parent's model:
// the refusal never reaches a `session_start` handler or the parent, and the child answers from a model nobody asked
// for.
it("refuses a spawn whose only match is refused, rather than starting on the parent's model", async () => {
	const flat = flatOpenaiId();
	const { started, result } = await startWithParent({ modelOverride: [flat] });
	expect([started, result.exitCode === 0]).toEqual([undefined, false]);
	expect(result.error).toContain(`${flat} matched but `);
}, 30_000);

it("refuses an agent whose own model the catalog lacks, rather than starting on the parent's model", async () => {
	const { started, result } = await startWithParent({ agentModel: [UNRESOLVED] });
	expect([started, result.exitCode === 0]).toEqual([undefined, false]);
	expect(result.error).toContain(`"${UNRESOLVED}" not found`);
}, 30_000);

it("starts a spawn whose requested model matches nothing on the parent's model", async () => {
	// The control: a model the spawn requested that the catalog lacks, with no chain of its own, runs on the parent's.
	const { parent, started, result } = await startWithParent({ modelOverride: [UNRESOLVED] });
	expect([started, result.exitCode]).toEqual([parent, 0]);
}, 30_000);
