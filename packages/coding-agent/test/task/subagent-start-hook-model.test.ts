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
	/** Key the bundled `openai` provider, so a match on another provider's flat id is a refused swap. */
	openaiKey?: boolean;
	settings?: Parameters<typeof Settings.isolated>[0];
	/** A models.yml the registry reads. */
	modelsYml?: string;
}

async function runWithStartHook(
	hook: ((pi: Parameters<ExtensionFactory>[0], mock: Model) => void) | undefined,
	spawn: SpawnInputs = {},
) {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	if (spawn.openaiKey) authStorage.keys.setRuntime("openai", "openai-key");
	const modelsPath = path.join(root, "models.yml");
	if (spawn.modelsYml !== undefined) await fs.writeFile(modelsPath, spawn.modelsYml);
	const modelRegistry =
		spawn.modelsYml === undefined
			? new ModelRegistry(authStorage)
			: new ModelRegistry(authStorage, modelsPath, { fetch: async () => new Response("", { status: 404 }) });
	let requests = 0;
	const mock = createMockModel({
		handler: () => {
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
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "work",
			index: 0,
			id: "StartHook",
			modelOverride: spawn.modelOverride ?? UNRESOLVED,
			parentAgentId: MAIN_AGENT_ID,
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
	expect(result.error).toContain(`${flatOpenaiId()} matched, but `);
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
	expect(result.error).toContain(
		`Model "${UNRESOLVED}" not found (fallback chain entry "${flat}" of "${UNRESOLVED}" matched `,
	);
	expect(result.error).toContain(`/${flat}, but `);
	expect(result.error).toContain("has no credentials; add them, then select it by that name)");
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
	expect(result.error).toContain(`Model "${UNRESOLVED}" not found (model role "default" ("${flat}") matched `);
	expect(result.error).toContain(`/${flat}, but `);
	expect(result.error).not.toContain("fallback chain entry");
}, 30_000);

it("names the default chain for a role that takes it, as the key the entry is written under", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: "@smol",
		settings: { modelRoles: { smol: UNRESOLVED }, "retry.fallbackChains": { default: [flat] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(fallback chain entry "${flat}" of "default" matched `);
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
	expect(result.error).toContain(`(fallback chain entry "${flat}" of "smol" matched `);
}, 30_000);

it("names a wildcard chain entry as configured, with the model it expanded to", async () => {
	const flat = flatOpenaiId();
	const requested = `anthropic/${flat.slice("openai/".length)}`;
	const { result } = await runKeyedOpenai({
		modelOverride: [requested],
		settings: { "retry.fallbackChains": { [requested]: ["openai/*"] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(fallback chain entry "openai/*" (${flat}) of "${requested}" matched `);
}, 30_000);

// Synthetic secrets in configuration the refusal message reads: an API-key shape (also a valid `@upstream` slug),
// a key no credential pattern knows (also a valid slug), a URL with credentials in it, and a role name with a
// key's shape.
const KEY_CANARY = "sk-proj-canaryAbCdEf0123456789abcdefABCDEF";
const UNSHAPED_CANARY = "xai-probeUnshapedCanary0123456789";
const URL_CANARY = "urlcanaryS3cr3t";
const SECRET_URL = `https://user:${URL_CANARY}@host.example/v1`;
const ROLE_CANARY = "sk-proj-rolecanary0123456789ABCDEFabcdef";

function expectNoCanary(error: string | undefined): void {
	for (const canary of [KEY_CANARY, UNSHAPED_CANARY, URL_CANARY, "host.example", ROLE_CANARY]) {
		expect(error).not.toContain(canary);
	}
}

it("names a chain entry by its position when a key sits in a suffix the resolver discarded", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: { "retry.fallbackChains": { [UNRESOLVED]: [`${flat}:${KEY_CANARY}`] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(fallback chain entry 1 of "${UNRESOLVED}" matched `);
	expectNoCanary(result.error);
}, 30_000);

it("names a chain entry with a key in its routing suffix by position, with its model and no route", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: { "retry.fallbackChains": { [UNRESOLVED]: [`${flat}@${KEY_CANARY}`] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(fallback chain entry 1 of "${UNRESOLVED}" (${flat}, route not shown) matched `);
	expect(result.error).not.toContain(`${flat}@`);
	expectNoCanary(result.error);
}, 30_000);

it("prints no route, even one no credential pattern recognizes", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: { "retry.fallbackChains": { [UNRESOLVED]: [`${flat}@${UNSHAPED_CANARY}`] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(fallback chain entry 1 of "${UNRESOLVED}" (${flat}, route not shown) matched `);
	expect(result.error).not.toContain(`${flat}@`);
	expectNoCanary(result.error);
}, 30_000);

it("names a chain entry by its position when it holds a URL with credentials", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: { "retry.fallbackChains": { [UNRESOLVED]: [`${flat}:${SECRET_URL}`] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(fallback chain entry 1 of "${UNRESOLVED}" matched `);
	expectNoCanary(result.error);
}, 30_000);

it("names a role but not its model when the model holds a URL with credentials", async () => {
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: {
			modelRoles: { default: `${flatOpenaiId()}:${SECRET_URL}` },
			"retry.fallbackChains": { default: ["openai/gpt-planted-unserved-7"] },
		},
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain('(model role "default" matched ');
	expectNoCanary(result.error);
}, 30_000);

it("does not name a chain key the requested model does not already name", async () => {
	// The chain is found through its role's assigned model, so its key is configuration text the message lacks.
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: { modelRoles: { [ROLE_CANARY]: UNRESOLVED }, "retry.fallbackChains": { [ROLE_CANARY]: [flat] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(fallback chain entry "${flat}" of a chain whose key is not shown matched `);
	expectNoCanary(result.error);
}, 30_000);

// A model key is quoted only as spelled in the request: a thinking suffix only the key holds is configuration text.
for (const [label, requested, key] of [
	["a thinking level the request does not hold", UNRESOLVED, `${UNRESOLVED}:auto`],
	["a suffix other than the requested one", `${UNRESOLVED}:high`, `${UNRESOLVED}:hi`],
] as const) {
	it(`does not name a chain key with ${label}`, async () => {
		const flat = flatOpenaiId();
		const { result } = await runKeyedOpenai({
			modelOverride: [requested],
			settings: { "retry.fallbackChains": { [key]: [flat] } },
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.error).toContain(`(fallback chain entry "${flat}" of a chain whose key is not shown matched `);
		expect(result.error).not.toContain(`"${key}"`);
	}, 30_000);
}

// The refusal of a spawn whose absent model's own chain names nothing prints that chain's key by the same rule.
for (const [label, chain] of [
	["an empty chain", []],
	["a chain whose only entry names nothing", ["openai/gpt-planted-unserved-7"]],
] as const) {
	it(`does not name the key of ${label} that the requested model does not already name`, async () => {
		const { result } = await runKeyedOpenai({
			modelOverride: [UNRESOLVED],
			settings: { modelRoles: { [ROLE_CANARY]: UNRESOLVED }, "retry.fallbackChains": { [ROLE_CANARY]: [...chain] } },
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.error).toContain(
			`requested ${UNRESOLVED}, which matches no model in the catalog, and a chain whose key is not shown names none.`,
		);
		expectNoCanary(result.error);
	}, 30_000);
}

it("names a refused requested-id clone by its base model where it says what matched", async () => {
	// `OpenRouter/<id>:<suffix>` names a keyed models.yml `OpenRouter`; the resolver clones the bundled `openrouter`
	// model, which has no key, into a model whose id carries the suffix.
	const base = getBundledModels("openrouter").find(model => !/[:@]/.test(model.id));
	if (!base) throw new Error("Expected a bundled openrouter model with a plain id");
	const modelsYml = [
		"providers:",
		"  OpenRouter:",
		"    api: openai-completions",
		"    baseUrl: http://127.0.0.1:1/v1",
		'    apiKey: "custom-key"',
		"    models:",
		"      - id: gateway-only",
		"        name: Gateway Only",
		"        contextWindow: 128000",
		"        maxTokens: 4096",
	].join("\n");
	const { result } = await withoutAmbientCredentials(() =>
		runWithStartHook(undefined, {
			modelOverride: [UNRESOLVED],
			modelsYml,
			settings: { "retry.fallbackChains": { [UNRESOLVED]: [`OpenRouter/${base.id}:${SECRET_URL}`] } },
		}),
	);
	expect(result.exitCode).not.toBe(0);
	// The `@` inside the URL suffix cannot be told from a route, so it is left out and said so.
	expect(result.error).toContain(
		`(fallback chain entry 1 of "${UNRESOLVED}" (openrouter/${base.id}, suffix not shown, route not shown) matched openrouter/${base.id} (suffix not shown, route not shown), but openrouter has no credentials`,
	);
	expectNoCanary(result.error);
}, 30_000);

// A thinking level is configured text the catalog id does not hold: the entry is named by position with its id.
it("names a chain entry with a thinking level by position, with its catalog id alone", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: { "retry.fallbackChains": { [UNRESOLVED]: [`${flat}:high`] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(fallback chain entry 1 of "${UNRESOLVED}" (${flat}) matched `);
	expect(result.error).not.toContain(":high");
}, 30_000);

it("names a role's model with a thinking level by its catalog id alone", async () => {
	const flat = flatOpenaiId();
	const { result } = await runKeyedOpenai({
		modelOverride: [UNRESOLVED],
		settings: {
			modelRoles: { default: `${flat}:high` },
			"retry.fallbackChains": { default: ["openai/gpt-planted-unserved-7"] },
		},
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(`(model role "default" ("${flat}") matched `);
	expect(result.error).not.toContain(":high");
}, 30_000);

// The release owner's probe: models.yml registers a literal OpenRouter model id with a credential URL inside it, and
// the registry holds it with no working credentials. Holding an id does not make it safe to print: only the bundled
// catalog's ids print in the refused-swap note, so the note names the provider and the chain position instead.
const LITERAL_CANARY = "LITERALCANARY";
const LITERAL_ID = `openai/gpt-planted-literal:https://u:${LITERAL_CANARY}@literalhost.example/v1`;
const LITERAL_MODELS_YML = [
	"providers:",
	"  openrouter:",
	"    api: openai-completions",
	"    baseUrl: https://openrouter.ai/api/v1",
	"    auth: oauth",
	"    models:",
	`      - id: "${LITERAL_ID}"`,
	"        name: Literal",
	"        contextWindow: 128000",
	"        maxTokens: 4096",
].join("\n");

function runLiteral(spawn: Pick<SpawnInputs, "modelOverride" | "settings">) {
	return withoutAmbientCredentials(() =>
		runWithStartHook(undefined, { ...spawn, openaiKey: true, modelsYml: LITERAL_MODELS_YML }),
	);
}

/** The note after `not found`: what this branch added to the message. */
function refusedSwapNoteOf(error: string | undefined): string {
	const start = error?.indexOf(" not found (") ?? -1;
	if (start === -1) throw new Error(`Expected a refused-swap note in: ${error}`);
	return error!.slice(start);
}

it("names a refused literal models.yml id in a chain entry by provider and position, without the id", async () => {
	const { result } = await runLiteral({
		modelOverride: [UNRESOLVED],
		settings: { "retry.fallbackChains": { [UNRESOLVED]: [LITERAL_ID] } },
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain(
		`(fallback chain entry 1 of "${UNRESOLVED}" matched openrouter (model id not shown), but openrouter has no credentials`,
	);
	expect(result.error).not.toContain(LITERAL_CANARY);
	expect(result.error).not.toContain("literalhost.example");
}, 30_000);

it("names a refused literal models.yml id as a role's model by provider, without the id", async () => {
	const { result } = await runLiteral({
		modelOverride: [UNRESOLVED],
		settings: {
			modelRoles: { default: LITERAL_ID },
			"retry.fallbackChains": { default: ["openai/gpt-planted-unserved-7"] },
		},
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.error).toContain('(model role "default" matched openrouter (model id not shown), but openrouter');
	expect(result.error).not.toContain(LITERAL_CANARY);
	expect(result.error).not.toContain("literalhost.example");
}, 30_000);

it("names a refused literal models.yml id as a wildcard expansion by provider, without the id", async () => {
	// A wildcard expands the requested id, so the request (which the message echoes, as 9ae88b95 does) holds the
	// canary; the note may hold it only as that echoed text, the chain key, and never as the expansion or the model.
	const requested = `anthropic/${LITERAL_ID.slice("openai/".length)}`;
	const { result } = await runLiteral({
		modelOverride: [requested],
		settings: { "retry.fallbackChains": { [requested]: ["openai/*"] } },
	});
	expect(result.exitCode).not.toBe(0);
	const note = refusedSwapNoteOf(result.error);
	expect(note).toContain(`(fallback chain entry 1 of "${requested}" matched openrouter (model id not shown), but`);
	expect(note.slice(note.indexOf(" matched "))).not.toContain(LITERAL_CANARY);
	expect(note).not.toContain(`(openai/gpt-planted-literal`);
}, 30_000);
