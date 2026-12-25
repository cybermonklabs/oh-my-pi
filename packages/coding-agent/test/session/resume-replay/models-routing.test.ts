import { Database } from "bun:sqlite";
import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../../../src/config/model-registry";
import { Settings } from "../../../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../../src/extensibility/extensions/loader";
import { AuthStorage, SqliteAuthCredentialStore } from "../../../src/session/auth-storage";
import { EventBus } from "../../../src/utils/event-bus";
import {
	assertReplayModelsRouted,
	checkReplayModels,
	ReplayModelsRoutingError,
	replayCliSettings,
	replayPluginCustomApis,
	replayStopModels,
} from "./models-routing";
import { FIXTURE_PROVIDER, fixtureDeclaration, GEMINI_LIKE, headResolution, KIMI_LIKE } from "./models-routing-fixture";
import { REPLAY_MODEL_BASE_URL, REPLAY_MODEL_STANDIN_AUTH } from "./network-guard";

const NO_CUSTOM_APIS: ReadonlySet<string> = new Set();
const scratch: string[] = [];
afterEach(() => {
	for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function scratchDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-models-routing-"));
	scratch.push(dir);
	return dir;
}

const selector = (model: { provider: string; id: string }): string => `${model.provider}/${model.id}`;

/** What the in-build check of `config`'s bytes for `models` throws, or null, under empty recorded settings layers. */
async function check(dir: string, config: unknown, models: [string, Model][]): Promise<unknown> {
	const settingsFile = path.join(dir, "settings.json");
	const roleSettingsFile = path.join(dir, "role.json");
	await Bun.write(settingsFile, "{}");
	await Bun.write(roleSettingsFile, "{}");
	return checkReplayModels({
		bytes: new TextEncoder().encode(Bun.YAML.stringify(config)),
		dir: fs.mkdtempSync(path.join(dir, "check-")),
		settingsFile,
		roleSettingsFile,
		models: new Map(models),
	}).then(
		() => null,
		(error: unknown) => error,
	);
}

const compat = (model: Model | undefined): Record<string, unknown> => (model?.compat ?? {}) as Record<string, unknown>;

it("passes a routed gemini-like and kimi-like declaration whose descriptors are the head's resolution, toolStrictMode mixed included", async () => {
	const dir = scratchDir();
	const declaration = fixtureDeclaration();
	assertReplayModelsRouted(declaration, NO_CUSTOM_APIS);
	const gemini = headResolution(path.join(dir, "gemini"), declaration, GEMINI_LIKE);
	const kimi = headResolution(path.join(dir, "kimi"), declaration, KIMI_LIKE);
	expect(compat(gemini).toolStrictMode).toBe("mixed");
	expect(compat(kimi).toolStrictMode).toBe("mixed");
	expect(
		await check(dir, declaration, [
			[selector(GEMINI_LIKE), gemini!],
			[selector(KIMI_LIKE), kimi!],
		]),
	).toBeNull();
});

// The catalog gives a local serving backend's compat to a host it counts as local (a `.local` name among them), as the
// recorded gateway's cluster address is, so the stand-in has to be such a host for the head to resolve the same compat.
it("resolves the stand-in as a local serving backend, so a descriptor resolved at a non-local host fails the check", async () => {
	const dir = scratchDir();
	const local = headResolution(path.join(dir, "local"), fixtureDeclaration(), GEMINI_LIKE);
	const remote = headResolution(
		path.join(dir, "remote"),
		fixtureDeclaration({ provider: { baseUrl: "http://gateway.replay.example" } }),
		GEMINI_LIKE,
	);
	const hostClass = (model: Model | undefined) => {
		const {
			clampOutputToModelMax,
			replayReasoningContent,
			toolSchemaFlavor,
			streamFirstEventTimeoutMs,
			streamIdleTimeoutMs,
		} = compat(model);
		return {
			clampOutputToModelMax,
			replayReasoningContent,
			toolSchemaFlavor,
			streamFirstEventTimeoutMs,
			streamIdleTimeoutMs,
		};
	};
	expect(hostClass(local)).toEqual({
		clampOutputToModelMax: true,
		replayReasoningContent: true,
		toolSchemaFlavor: "grammar",
		streamFirstEventTimeoutMs: 0,
		streamIdleTimeoutMs: 300_000,
	});
	expect(hostClass(remote)).toEqual({
		clampOutputToModelMax: false,
		replayReasoningContent: false,
		toolSchemaFlavor: undefined,
		streamFirstEventTimeoutMs: undefined,
		streamIdleTimeoutMs: undefined,
	});
	const refused = await check(dir, fixtureDeclaration(), [[selector(GEMINI_LIKE), remote!]]);
	expect(refused).toBeInstanceOf(ReplayModelsRoutingError);
	expect(refused).toMatchObject({
		code: "replay-models-selector-mismatch",
		at: selector(GEMINI_LIKE),
		fields: [
			"compat.clampOutputToModelMax",
			"compat.replayReasoningContent",
			"compat.streamFirstEventTimeoutMs",
			"compat.streamIdleTimeoutMs",
			"compat.toolSchemaFlavor",
		],
	});
});

// The child's model must be the descriptor whole: a file that restates the resolved compat as the model's own, less the
// `toolStrictMode` the file's schema refuses, gives the child that compat as its config.
it("refuses a file that restates the descriptor's resolved compat without toolStrictMode, naming the selector and fields", async () => {
	const dir = scratchDir();
	const gemini = headResolution(path.join(dir, "gemini"), fixtureDeclaration(), GEMINI_LIKE);
	const { toolStrictMode: _refused, ...restated } = compat(gemini);
	const refused = await check(dir, fixtureDeclaration({ gemini: { compat: restated } }), [
		[selector(GEMINI_LIKE), gemini!],
	]);
	expect(refused).toBeInstanceOf(ReplayModelsRoutingError);
	expect(refused).toMatchObject({
		code: "replay-models-selector-mismatch",
		at: selector(GEMINI_LIKE),
		fields: ["compatConfig"],
	});
});

const at = `providers.${FIXTURE_PROVIDER}`;
const headers = { "x-litellm-tags": "recorded" };
const REFUSALS: [string, Parameters<typeof fixtureDeclaration>[0], string, string][] = [
	[
		"a provider baseUrl outside the stand-in",
		{ provider: { baseUrl: "http://gateway.fixture.svc.cluster.local:4000" } },
		"replay-models-provider-base-url",
		`${at}.baseUrl`,
	],
	[
		"a provider without a baseUrl",
		{ provider: { baseUrl: undefined } },
		"replay-models-provider-base-url",
		`${at}.baseUrl`,
	],
	[
		"a model baseUrl outside the stand-in",
		{ gemini: { baseUrl: "http://gateway.replay.example" } },
		"replay-models-model-base-url",
		`${at}.models.0.baseUrl`,
	],
	[
		"a recorded apiKey",
		{ provider: { apiKey: "!cat /recorded/key" } },
		"replay-models-provider-api-key",
		`${at}.apiKey`,
	],
	["provider headers", { provider: { headers } }, "replay-models-headers", `${at}.headers`],
	["model headers", { gemini: { headers } }, "replay-models-headers", `${at}.models.0.headers`],
	[
		"model override headers",
		{ provider: { modelOverrides: { [GEMINI_LIKE.id]: { headers } } } },
		"replay-models-headers",
		`${at}.modelOverrides.${GEMINI_LIKE.id}.headers`,
	],
	["stored OAuth credentials", { provider: { auth: "oauth" } }, "replay-models-provider-auth", `${at}.auth`],
	[
		"discovery",
		{ provider: { discovery: { type: "openai-models-list" } } },
		"replay-models-discovery",
		`${at}.discovery`,
	],
	["a gateway transport", { provider: { transport: "pi-native" } }, "replay-models-transport", `${at}.transport`],
	[
		"a provider remote compaction endpoint",
		{ provider: { remoteCompaction: { v2Endpoint: "https://compact.example/v1/responses" } } },
		"replay-models-remote-compaction-endpoint",
		`${at}.remoteCompaction.v2Endpoint`,
	],
	[
		"a model remote compaction endpoint",
		{ gemini: { remoteCompaction: { endpoint: "https://compact.example/v1/responses/compact" } } },
		"replay-models-remote-compaction-endpoint",
		`${at}.models.0.remoteCompaction.endpoint`,
	],
	[
		"a model override remote compaction endpoint",
		{
			provider: {
				modelOverrides: {
					[GEMINI_LIKE.id]: { remoteCompaction: { streamingEndpoint: "https://compact.example/v1/responses" } },
				},
			},
		},
		"replay-models-remote-compaction-endpoint",
		`${at}.modelOverrides.${GEMINI_LIKE.id}.remoteCompaction.streamingEndpoint`,
	],
];

for (const [name, change, code, field] of REFUSALS)
	it(`refuses ${name} by name`, () => {
		let refused: unknown;
		try {
			assertReplayModelsRouted(fixtureDeclaration(change), NO_CUSTOM_APIS);
		} catch (error) {
			refused = error;
		}
		expect(refused).toBeInstanceOf(ReplayModelsRoutingError);
		expect(refused).toMatchObject({ code, at: field });
	});

it("passes a routed declaration that keeps the recorded apiKey auth and a stand-in model baseUrl", () => {
	expect(() =>
		assertReplayModelsRouted(
			fixtureDeclaration({ provider: { auth: "apiKey" }, gemini: { baseUrl: REPLAY_MODEL_BASE_URL } }),
			NO_CUSTOM_APIS,
		),
	).not.toThrow();
});

/**
 * A routed models.yml of three gateways: the stop's, one the settings give the smol role, and one that declares the stop
 * model's id but that no stop or role uses. Its recorded settings, as the child gets them, name the default and smol
 * roles' models.
 */
async function threeGateways(dir: string): Promise<{ bytes: Uint8Array; configFiles: string[] }> {
	const gateway = (api: string, id: string) => ({
		baseUrl: REPLAY_MODEL_BASE_URL,
		apiKey: REPLAY_MODEL_STANDIN_AUTH,
		api,
		models: [{ id, name: id, input: ["text"], contextWindow: 128_000, maxTokens: 8192 }],
	});
	const bytes = new TextEncoder().encode(
		Bun.YAML.stringify({
			providers: {
				"stop-gw": gateway("openai-completions", GEMINI_LIKE.id),
				"smol-gw": gateway("anthropic-messages", "smol-fixture"),
				"unused-gw": gateway("openai-completions", GEMINI_LIKE.id),
			},
		}),
	);
	const settingsFile = path.join(dir, "settings.json");
	const roleSettingsFile = path.join(dir, "role.json");
	await Bun.write(
		settingsFile,
		JSON.stringify({ "modelRoles.default": `stop-gw/${GEMINI_LIKE.id}`, "modelRoles.smol": "smol-gw/smol-fixture" }),
	);
	await Bun.write(roleSettingsFile, "{}");
	return {
		bytes,
		configFiles: [
			await replayCliSettings(settingsFile, path.join(dir, "settings.yml")),
			await replayCliSettings(roleSettingsFile, path.join(dir, "role-settings.yml")),
		],
	};
}

it("keeps the stop's provider and each provider a role of the child's settings is assigned, and disables every other declared one", async () => {
	const dir = scratchDir();
	const { bytes, configFiles } = await threeGateways(dir);
	const models = await replayStopModels({
		bytes,
		dir: fs.mkdtempSync(path.join(dir, "stop-")),
		configFiles,
		provider: "stop-gw",
		disabled: ["ollama"],
	});
	expect(models.disabledProviders).toEqual(["ollama", "unused-gw"]);
	expect(models.roles.default).toEqual({ provider: "stop-gw", id: GEMINI_LIKE.id, api: "openai-completions" });
	expect(models.roles.smol).toEqual({ provider: "smol-gw", id: "smol-fixture", api: "anthropic-messages" });
});

// Another stop's recorded provider stays disabled at this stop, a role's provider or not: its discovery could start the
// shared models.dev request first, which the stand-in answers for the stop's own provider only.
it("keeps another stop's recorded provider disabled though a role is assigned its model, and gives that role none of it", async () => {
	const dir = scratchDir();
	const { bytes, configFiles } = await threeGateways(dir);
	const models = await replayStopModels({
		bytes,
		dir: fs.mkdtempSync(path.join(dir, "stop-")),
		configFiles,
		provider: "stop-gw",
		disabled: ["smol-gw"],
	});
	expect(models.disabledProviders).toEqual(["smol-gw", "unused-gw"]);
	expect(Object.values(models.roles).filter(model => model.provider !== "stop-gw")).toEqual([]);
});

// Every routed provider sends to the one stand-in address, so the stand-in cannot tell a declared provider that no stop
// records from the stop's own: the child must not reach one.
it("leaves the child no model of a declared provider no stop or role uses, though it declares the stop model's id", async () => {
	const dir = scratchDir();
	const { bytes, configFiles } = await threeGateways(dir);
	const { disabledProviders } = await replayStopModels({
		bytes,
		dir: fs.mkdtempSync(path.join(dir, "stop-")),
		configFiles,
		provider: "stop-gw",
		disabled: [],
	});
	const child = fs.mkdtempSync(path.join(dir, "child-"));
	const overlay = path.join(child, "replay-overlay.yml");
	await Bun.write(overlay, Bun.YAML.stringify({ disabledProviders }));
	await Bun.write(path.join(child, "models.yml"), bytes);
	const settings = await Settings.loadIsolated({
		cwd: child,
		agentDir: child,
		inMemory: true,
		configFiles: [...configFiles, overlay],
	});
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	try {
		const registry = new ModelRegistry(auth, path.join(child, "models.yml"), { settings });
		expect(registry.find("unused-gw", GEMINI_LIKE.id)).toBeUndefined();
		expect(registry.find("stop-gw", GEMINI_LIKE.id)?.provider).toBe("stop-gw");
		expect(registry.find("smol-gw", "smol-fixture")?.provider).toBe("smol-gw");
	} finally {
		auth.close();
	}
});

/** A routed gateway `name` of one model, `change` set on the provider and on its model. */
function routedGateway(
	name: string,
	change: { provider?: Record<string, unknown>; model?: Record<string, unknown> } = {},
): { providers: Record<string, unknown> } {
	return {
		providers: {
			[name]: {
				baseUrl: REPLAY_MODEL_BASE_URL,
				apiKey: REPLAY_MODEL_STANDIN_AUTH,
				api: "openai-completions",
				models: [
					{ id: "routed-fixture", input: ["text"], contextWindow: 128_000, maxTokens: 8192, ...change.model },
				],
				...change.provider,
			},
		},
	};
}

// pi-ai sends these past `streamDispatch` (`streamSimpleRequest`), where the child records which model a request was
// sent for, so each of their completions would fail the run as one without its caller.
const UNDISPATCHED: [string, unknown, string][] = [
	["the kimi-code provider", routedGateway("kimi-code"), "providers.kimi-code"],
	["the synthetic provider", routedGateway("synthetic"), "providers.synthetic"],
	["the gitlab-duo provider", routedGateway("gitlab-duo"), "providers.gitlab-duo"],
	[
		"a model on the gitlab-duo-agent api",
		routedGateway("replay-gw", { model: { api: "gitlab-duo-agent" } }),
		"providers.replay-gw.models.0.api",
	],
	[
		"a provider on the gitlab-duo-agent api",
		routedGateway("replay-gw", { provider: { api: "gitlab-duo-agent" } }),
		"providers.replay-gw.api",
	],
	[
		"a model override on the gitlab-duo-agent api",
		routedGateway("replay-gw", { provider: { modelOverrides: { "routed-fixture": { api: "gitlab-duo-agent" } } } }),
		"providers.replay-gw.modelOverrides.routed-fixture.api",
	],
];

for (const [name, config, field] of UNDISPATCHED)
	it(`refuses ${name}, which pi-ai sends past its dispatch`, () => {
		let refused: unknown;
		try {
			assertReplayModelsRouted(config, NO_CUSTOM_APIS);
		} catch (error) {
			refused = error;
		}
		expect(refused).toMatchObject({ code: "replay-models-undispatched", at: field });
	});

// A plugin's provider with its own `streamSimple` becomes a custom API once the child's extension runner binds its
// registry, and pi-ai then sends that api's requests through the plugin's stream.
it("refuses an api a plugin registers its own stream for, which pi-ai sends past its dispatch as a custom API", async () => {
	const runtime = new ExtensionRuntime();
	await loadExtensionFromFactory(
		pi => {
			pi.registerProvider("plugin-gw", {
				api: "replay-fixture-custom-api",
				streamSimple: () => {
					throw new Error("replay-fixture-stream-unused");
				},
			});
			pi.registerProvider("plain-gw", { api: "replay-fixture-plain-api", baseUrl: REPLAY_MODEL_BASE_URL });
		},
		scratchDir(),
		new EventBus(),
		runtime,
		"replay-fixture-plugin",
	);
	const customApis = replayPluginCustomApis(runtime.pendingProviderRegistrations);
	expect(() =>
		assertReplayModelsRouted(routedGateway("replay-gw", { model: { api: "replay-fixture-plain-api" } }), customApis),
	).not.toThrow();
	let refused: unknown;
	try {
		assertReplayModelsRouted(routedGateway("replay-gw", { model: { api: "replay-fixture-custom-api" } }), customApis);
	} catch (error) {
		refused = error;
	}
	expect(refused).toMatchObject({ code: "replay-models-undispatched", at: "providers.replay-gw.models.0.api" });
});

// A provider-only entry routes the provider's bundled models, which keep the api the catalog gives them, so no literal
// `api` field of the file names it.
it("refuses a declared provider whose bundled model the registry resolves to an api pi-ai sends past its dispatch", async () => {
	const dir = scratchDir();
	const config = {
		providers: { "gitlab-duo-agent": { baseUrl: REPLAY_MODEL_BASE_URL, apiKey: REPLAY_MODEL_STANDIN_AUTH } },
	};
	expect(() => assertReplayModelsRouted(config, NO_CUSTOM_APIS)).not.toThrow();
	expect(await check(dir, config, [])).toMatchObject({
		code: "replay-models-undispatched",
		at: "gitlab-duo-agent/claude_sonnet_4_6_vertex",
		fields: ["api"],
	});
});
