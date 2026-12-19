import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, Effort, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { selectorCandidates } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveCliModel,
	resolveConfiguredModelPatterns,
	resolveModelScope,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSessionOptions as buildCliSessionOptions,
	rebuildScopedModels,
	resolveScopedModels,
} from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { compactionThresholdSettings, createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/subagent-settings";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	getRetryFallbackRole,
	installRetryFallbackRole,
	type RetryFallbackRole,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { getRestorableSessionModels } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { MODEL_FALLBACK_NOTICE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { postmortem, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { withoutAmbientCredentials } from "./helpers/ambient-credentials";

import {
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";

describe("createAgentSession deferred model pattern resolution", () => {
	let tempDir: string;
	let fixtureDir: string;
	let fixtureAuthStorage: AuthStorage;
	let fixtureModelRegistry: ModelRegistry;
	const authStoragesToClose: AuthStorage[] = [];

	beforeAll(() => {
		fixtureDir = path.join(os.tmpdir(), `pi-sdk-model-selection-fixture-${Snowflake.next()}`);
		fs.mkdirSync(fixtureDir, { recursive: true });
		fixtureAuthStorage = createInMemoryAuthStorage();
		fixtureModelRegistry = new ModelRegistry(fixtureAuthStorage, path.join(fixtureDir, "models.yml"));
	});

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-model-selection-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		// The fixture registry is shared by every test: a cooldown one test's failure recorded must not route the next.
		fixtureModelRegistry.clearSuppressedSelectors();
		schedulerClockMocked = false;
		for (const authStorage of authStoragesToClose) {
			authStorage.close();
		}
		authStoragesToClose.length = 0;
		// Sessions without explicit settings run `Settings.init({ agentDir: tempDir })`, which
		// opens `<tempDir>/agent.db` process-wide; release it so Windows can delete tempDir.
		resetSettingsForTest();
		AgentStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			removeSyncWithRetries(tempDir);
		}
	});

	afterAll(() => {
		fixtureAuthStorage.close();
		removeSyncWithRetries(fixtureDir);
	});

	const providerExtension: ExtensionFactory = pi => {
		pi.registerProvider("runtime-provider", {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [
				{
					id: "runtime-model",
					name: "Runtime Model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
				{
					id: "runtime-fallback-model",
					name: "Runtime Fallback Model",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
	};

	const dynamicOnlyProviderConfig: ProviderConfigInput = {
		baseUrl: "https://runtime.example.com/v1",
		apiKey: "RUNTIME_KEY",
		api: "openai-completions",
		fetchDynamicModels: async () => [
			{
				id: "cached-runtime-model",
				name: "Cached Runtime Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
	};

	const dynamicOnlyProviderExtension: ExtensionFactory = pi => {
		pi.registerProvider("runtime-provider", dynamicOnlyProviderConfig);
	};

	function buildSessionOptions(modelPattern: string | string[]) {
		// Reuse one empty registry across these model-only cases. Opening a fresh
		// AuthStorage runs the full SQLite schema setup, while every session here
		// registers and removes the same inline provider on its own lifecycle.
		const authStorage = fixtureAuthStorage;
		const modelRegistry = fixtureModelRegistry;
		return {
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern,
		};
	}

	test("resolves explicit modelPattern after extension providers register", async () => {
		const { session, modelFallbackMessage } = await createAgentSession(
			buildSessionOptions("runtime-provider/runtime-model"),
		);

		try {
			expect(session.model).toBeDefined();
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("lets a child task spawn a model agent inherited from its parent", async () => {
		const bundledTask = getBundledAgent("task");
		if (!bundledTask) throw new Error("Expected bundled task agent");
		const modelAgent: AgentDefinition = {
			...bundledTask,
			name: "m1",
			model: ["runtime-provider/runtime-model"],
		};
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [bundledTask], projectAgentsDir: null });
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return {
				index: options.index,
				id: options.id,
				agent: options.agent.name,
				agentSource: options.agent.source,
				task: options.task,
				exitCode: 0,
				output: "done",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
			};
		});
		const { session } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-model"),
			settings: Settings.isolated({ "async.enabled": false }),
			toolNames: ["task"],
			inheritedSessionAgents: [modelAgent],
		});

		try {
			const taskTool = session.getToolByName("task");
			if (!taskTool) throw new Error("Expected child task tool");
			await taskTool.execute("nested-model-agent-call", {
				agent: "m1",
				task: "Inspect the target with the tagged model.",
			});

			expect(dispatched[0]?.modelOverride).toEqual(["runtime-provider/runtime-model"]);
		} finally {
			await session.dispose();
		}
	});

	async function startPrewalkSession(
		prewalkInto: string | undefined,
		{
			model = "runtime-provider/runtime-model",
			defaultRole,
			smolRole,
			extension = providerExtension,
			authenticatedProvider,
			hasUI = false,
			onPrewalkWarning,
		}: {
			model?: string;
			defaultRole?: string;
			smolRole?: string;
			extension?: ExtensionFactory;
			authenticatedProvider?: string;
			hasUI?: boolean;
			onPrewalkWarning?: (warning: string) => void;
		} = {},
	) {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		if (authenticatedProvider) authStorage.keys.setRuntime(authenticatedProvider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const settings = Settings.isolated();
		if (defaultRole) settings.setModelRole("default", defaultRole);
		if (smolRole) settings.setModelRole("smol", smolRole);
		const cliOptions = await buildCliSessionOptions(
			parseArgs(["--model", model, ...(prewalkInto ? ["--prewalk-into", prewalkInto] : ["--prewalk"])]),
			[],
			SessionManager.inMemory(),
			modelRegistry,
			settings,
		);
		const { session } = await createAgentSession({
			...cliOptions,
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			hasUI,
			onPrewalkWarning,
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});
		return session;
	}

	test("resolves prewalk target registered by an extension", async () => {
		const session = await startPrewalkSession("runtime-provider/runtime-fallback-model:low");
		try {
			expect(session.model?.id).toBe("runtime-model");
			expect(session.getPrewalkState()?.target.id).toBe("runtime-fallback-model");
			expect(session.getPrewalkState()?.thinkingLevel).toBe(Effort.Low);
		} finally {
			await session.dispose();
		}
	});

	test("resolves the default smol prewalk role from an extension", async () => {
		const session = await startPrewalkSession(undefined, {
			smolRole: "runtime-provider/runtime-fallback-model:low",
		});
		try {
			expect(session.getPrewalkState()?.target.id).toBe("runtime-fallback-model");
			expect(session.getPrewalkState()?.thinkingLevel).toBe(Effort.Low);
		} finally {
			await session.dispose();
		}
	});

	test("prefers an earlier extension role target to a later bundled fallback", async () => {
		const fallback = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!fallback) throw new Error("expected claude-sonnet-4-5 to be bundled");
		const session = await startPrewalkSession("@default", {
			defaultRole: `runtime-provider/runtime-fallback-model:low,${fallback.provider}/${fallback.id}`,
			authenticatedProvider: fallback.provider,
		});
		try {
			expect(session.getPrewalkState()?.target.provider).toBe("runtime-provider");
			expect(session.getPrewalkState()?.target.id).toBe("runtime-fallback-model");
			expect(session.getPrewalkState()?.thinkingLevel).toBe(Effort.Low);
		} finally {
			await session.dispose();
		}
	});

	test("keeps a bundled fallback when the earlier extension target is absent", async () => {
		const startup = getBundledModel("anthropic", "claude-opus-4-5");
		const fallback = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!startup || !fallback) throw new Error("expected bundled models");
		const session = await startPrewalkSession("@default", {
			model: `${startup.provider}/${startup.id}`,
			defaultRole: `runtime-provider/missing,${fallback.provider}/${fallback.id}`,
			authenticatedProvider: fallback.provider,
			extension: () => {},
		});
		try {
			expect(session.model?.id).toBe(startup.id);
			expect(session.getPrewalkState()?.target.id).toBe(fallback.id);
		} finally {
			await session.dispose();
		}
	});

	test("fetches a mixed-case cold extension provider without probing unrelated providers", async () => {
		const unrelatedFetch = vi.fn(async () => []);
		const extension: ExtensionFactory = pi => {
			pi.registerProvider("runtime-provider", dynamicOnlyProviderConfig);
			pi.registerProvider("unrelated-provider", {
				...dynamicOnlyProviderConfig,
				fetchDynamicModels: unrelatedFetch,
			});
		};
		const session = await startPrewalkSession("Runtime-Provider/cached-runtime-model", {
			model: "anthropic/claude-sonnet-4-5",
			authenticatedProvider: "anthropic",
			extension,
			hasUI: true,
		});
		try {
			expect(session.getPrewalkState()?.target.id).toBe("cached-runtime-model");
			expect(unrelatedFetch).not.toHaveBeenCalled();
		} finally {
			await session.dispose();
		}
	});

	test("warns and continues when an extension prewalk target never registers", async () => {
		const writes = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const warnings: string[] = [];
		const session = await startPrewalkSession("missing-provider/missing-model", {
			onPrewalkWarning: warning => warnings.push(warning),
		});
		try {
			expect(session.getPrewalkState()).toBeUndefined();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("missing-provider/missing-model");
			expect(writes).not.toHaveBeenCalled();
		} finally {
			await session.dispose();
		}
	});

	test("resolves explicit dynamic-only modelPattern from fresh runtime cache", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const modelsPath = path.join(tempDir, "models.yml");
		const primerRegistry = new ModelRegistry(authStorage, modelsPath);
		primerRegistry.registerProvider("runtime-provider", dynamicOnlyProviderConfig, "ext://runtime");
		await primerRegistry.refreshRuntimeProviders("online");
		const modelRegistry = new ModelRegistry(authStorage, modelsPath);

		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [dynamicOnlyProviderExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern: "runtime-provider/cached-runtime-model",
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("cached-runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("defers online runtime discovery until the UI starts it after first paint", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("missing bundled startup model");
		let fetches = 0;
		const extension: ExtensionFactory = pi => {
			pi.registerProvider("deferred-runtime-provider", {
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => {
					fetches += 1;
					return [
						{
							id: "deferred-runtime-model",
							name: "Deferred Runtime Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 8192,
						},
					];
				},
			});
		};

		const result = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			model,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			hasUI: true,
		});

		try {
			expect(fetches).toBe(0);
			expect(result.startBackgroundModelDiscovery).toBeDefined();
			await result.startBackgroundModelDiscovery?.();
			expect(fetches).toBe(1);
			expect(modelRegistry.find("deferred-runtime-provider", "deferred-runtime-model")).toBeDefined();
		} finally {
			await result.session.dispose();
		}
	});

	test("preserves an explicit model when a reused registry already finished discovery", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		modelRegistry.refreshInBackground("offline");
		await modelRegistry.awaitInitialBackgroundRefresh();

		const catalogModel = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!catalogModel) throw new Error("missing bundled registry model");
		const explicitModel = buildModel({
			id: catalogModel.id,
			name: "Explicit Claude endpoint",
			api: catalogModel.api,
			provider: catalogModel.provider,
			baseUrl: "https://explicit-sdk-endpoint.example/v1",
			reasoning: catalogModel.reasoning,
			input: [...catalogModel.input],
			cost: catalogModel.cost,
			contextWindow: 321_000,
			maxTokens: 12_345,
		});

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			model: explicitModel,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			// Flush a reconciler armed against the already-settled refresh; an
			// incorrect explicit-model opt-in would replace the model here.
			await Promise.resolve();
			expect(session.model?.baseUrl).toBe("https://explicit-sdk-endpoint.example/v1");
			expect(session.model?.contextWindow).toBe(321_000);
			expect(session.model?.maxTokens).toBe(12_345);
		} finally {
			await session.dispose();
		}
	});

	test("hydrates credential-scoped model caches before fallback validation", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const providers = [
			{ id: "opencode-go", apiKey: "go-test-key", baseUrl: "https://opencode.ai/zen/go/v1" },
			{ id: "opencode-zen", apiKey: "zen-test-key", baseUrl: "https://opencode.ai/zen/v1" },
			{ id: "github-copilot", apiKey: "copilot-test-key", baseUrl: "https://api.githubcopilot.com" },
		];
		authStorage.keys.setRuntime("openai", "openai-test-key");
		const modelsPath = path.join(tempDir, "models.yml");
		const fallbackSelectors: string[] = [];
		for (const provider of providers) {
			authStorage.keys.setRuntime(provider.id, provider.apiKey);
			const cachedModel = buildModel({
				id: "discovered-only-model",
				name: "Discovered Only Model",
				api: "openai-responses",
				provider: provider.id,
				baseUrl: provider.baseUrl,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 16_384,
			});
			writeModelCache(
				resolveModelCacheProviderId(provider.id, { apiKey: provider.apiKey }),
				Date.now(),
				[cachedModel],
				true,
				"",
				path.join(tempDir, "models.db"),
			);
			fallbackSelectors.push(`${provider.id}/${cachedModel.id}`);
		}
		const modelRegistry = new ModelRegistry(authStorage, modelsPath);
		const settings = Settings.isolated({
			"retry.fallbackChains": { default: fallbackSelectors },
		});

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern: "openai/gpt-4o-mini",
		});

		try {
			expect(session.configWarnings.filter(warning => warning.includes("discovered-only-model"))).toEqual([]);
		} finally {
			await session.dispose();
		}
	});

	test("a provider-qualified pattern its usable provider lacks does not start on another provider's flat id", async () => {
		// `openai` has a key but no `<x>`; a bundled provider with no key lists the
		// flat id `openai/<x>`. Starting there would answer a request for openai from
		// a provider the user did not name and cannot use, so the pattern is not found.
		const flat = getBundledModels("kilo").find(
			model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
		);
		if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
		// Only `openai` may be usable: a keyed provider that carries the same flat id
		// (an `OPENROUTER_API_KEY` in the developer's shell) is a legitimate match.
		await withoutAmbientCredentials(async () => {
			const authStorage = createInMemoryAuthStorage();
			authStoragesToClose.push(authStorage);
			authStorage.keys.setRuntime("openai", "openai-key");
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
				fetch: async () => new Response("", { status: 404 }),
			});
			expect([...new Set(modelRegistry.getAvailable().map(model => model.provider))]).toEqual(["openai"]);

			const { session, modelFallbackMessage } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({}),
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
				modelPattern: flat.id,
			});

			try {
				expect([session.model?.provider, modelFallbackMessage]).toEqual([
					undefined,
					expect.stringContaining(`"${flat.id}" not found (`),
				]);
				expect(modelFallbackMessage).toMatch(
					/matched, but \S+ has no credentials; add them, then select it by that name\)/,
				);
			} finally {
				await session.dispose();
			}
		});
	});

	describe("a deferred pattern's provider swap", () => {
		const flat = getBundledModels("kilo").find(
			model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
		);
		if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
		const bare = flat.id.slice("openai/".length);
		/** A real registry with `openai` keyed (unless `keyOpenai` is false) and `modelsYml` written. */
		const registryWith = (authStorage: AuthStorage, options: { modelsYml?: string; keyOpenai?: boolean }) => {
			if (options.keyOpenai !== false) authStorage.keys.setRuntime("openai", "openai-key");
			const modelsPath = path.join(tempDir, "models.yml");
			if (options.modelsYml) fs.writeFileSync(modelsPath, options.modelsYml);
			else fs.rmSync(modelsPath, { force: true });
			return new ModelRegistry(authStorage, modelsPath, { fetch: async () => new Response("", { status: 404 }) });
		};
		/** The provider a session started for `modelPattern` lands on. */
		const startOn = (
			adjust: (registry: ModelRegistry) => void,
			modelPattern = flat.id,
			options: { modelsYml?: string; keyOpenai?: boolean; settings?: Parameters<typeof Settings.isolated>[0] } = {},
		) =>
			withoutAmbientCredentials(async () => {
				const authStorage = createInMemoryAuthStorage();
				authStoragesToClose.push(authStorage);
				const modelRegistry = registryWith(authStorage, options);
				adjust(modelRegistry);
				const { session } = await createAgentSession({
					cwd: tempDir,
					agentDir: tempDir,
					authStorage,
					modelRegistry,
					settings: Settings.isolated(options.settings ?? {}),
					sessionManager: SessionManager.inMemory(),
					disableExtensionDiscovery: true,
					extensions: [],
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					skipPythonPreflight: true,
					rules: [],
					preloadedCustomToolPaths: [],
					toolNames: ["read"],
					modelPattern,
				});
				try {
					return session.model?.provider;
				} finally {
					await session.dispose();
					vi.restoreAllMocks();
				}
			});
		/** The provider a `@review` role set to `selector` resolves to through `resolveCliModel`. */
		const roleOn = (selector: string, options: { modelsYml?: string; keyOpenai?: boolean }) =>
			withoutAmbientCredentials(() => {
				const authStorage = createInMemoryAuthStorage();
				authStoragesToClose.push(authStorage);
				const modelRegistry = registryWith(authStorage, options);
				return resolveCliModel({
					cliModel: "@review",
					modelRegistry,
					settings: Settings.isolated({ modelRoles: { review: selector } }),
				}).model?.provider;
			});
		const customProvider = (name: string, models: string) =>
			[
				"providers:",
				`  ${name}:`,
				"    api: openai-completions",
				"    baseUrl: http://127.0.0.1:1/v1",
				'    apiKey: "custom-key"',
				models,
			].join("\n");
		const oneModelYml =
			"    models:\n      - id: gateway-only\n        name: Gateway Only\n        contextWindow: 128000\n        maxTokens: 4096";
		const emptyRosterYml = "    discovery:\n      type: openai-models-list";
		const dropOpenai = (registry: ModelRegistry) => {
			const listed = registry.getAvailable.bind(registry);
			const all = registry.getAll.bind(registry);
			vi.spyOn(registry, "getAvailable").mockImplementation(kind =>
				listed(kind).filter(model => model.provider !== "openai"),
			);
			vi.spyOn(registry, "getAll").mockImplementation(kind =>
				all(kind).filter(model => model.provider !== "openai"),
			);
		};

		test("is refused while the named provider's endpoint lists nothing yet", async () => {
			// `openai` has a key whether it keeps catalog rows or drops out of the catalog.
			const listsNothing = await startOn(registry => {
				const listed = registry.getAvailable.bind(registry);
				vi.spyOn(registry, "getAvailable").mockImplementation(kind =>
					listed(kind).filter(model => model.provider !== "openai"),
				);
			});
			expect([listsNothing, await startOn(dropOpenai)]).toEqual([undefined, undefined]);
		});

		test("is refused when the named provider is typed in another case", async () => {
			expect(await startOn(dropOpenai, `OpenAI/${bare}`)).toBeUndefined();
		});

		test("is no swap when the aggregator borrows credentials through an env alias", async () => {
			const aggregatorAliasKeyed = await startOn(registry => {
				const own = registry.hasConfiguredProviderAuth.bind(registry);
				vi.spyOn(registry, "hasConfiguredProviderAuth").mockImplementation(
					provider => provider !== "openai" || own(provider),
				);
			});
			expect(getBundledModel(aggregatorAliasKeyed as never, flat.id as never)?.id).toBe(flat.id);
		});

		test("counts a keyed models.yml provider with models, typed in either case", async () => {
			const modelsYml = customProvider("OpenAI", oneModelYml);
			expect([
				await startOn(() => {}, `OpenAI/${bare}`, { modelsYml, keyOpenai: false }),
				await startOn(() => {}, `openai/${bare}`, { modelsYml, keyOpenai: false }),
			]).toEqual([undefined, undefined]);
		});

		test("counts a keyed models.yml provider whose endpoint lists nothing, typed in either case", async () => {
			const modelsYml = customProvider("OpenAI", emptyRosterYml);
			expect([
				await startOn(() => {}, `OpenAI/${bare}`, { modelsYml, keyOpenai: false }),
				await startOn(() => {}, `openai/${bare}`, { modelsYml, keyOpenai: false }),
			]).toEqual([undefined, undefined]);
		});

		test("judges the matched provider by its exact id, on the SDK and on a role", async () => {
			// A keyed models.yml `OpenRouter` is not the bundled unkeyed `openrouter`: its key
			// neither unlocks the bundled copy nor makes `OpenRouter/<id>` name it.
			const modelsYml = customProvider("OpenRouter", oneModelYml);
			expect([
				await startOn(() => {}, flat.id, { modelsYml }),
				await startOn(() => {}, `OpenRouter/${flat.id}`, { modelsYml }),
				await roleOn(flat.id, { modelsYml }),
				await roleOn(`OpenRouter/${flat.id}`, { modelsYml }),
			]).toEqual([undefined, undefined, undefined, undefined]);
		});

		// Sami, dispatch://INFRA-5923/comment/6575b010-8d5c-4bc1-abbf-605309d72439: a refusal must not break the
		// fallback chain of the model the user asked for. The session starts on the chain, and says it did.
		describe("reads the requested model's own fallback chain", () => {
			/** A keyed `openai` chat model the chain can serve from, which is not the refused copy. */
			const keyedEntry = getBundledModels("openai").find(
				model => model.id.startsWith("gpt-") && !/[:@]/.test(model.id) && model.id !== bare,
			);
			if (!keyedEntry) throw new Error("Expected a second bundled openai chat model");
			const entrySelector = `openai/${keyedEntry.id}`;
			/** A session started for `modelPattern` with `chain` configured for the refused selector, given to `body`. */
			const onChain = <T>(
				chain: string[],
				body: (context: {
					session: AgentSession;
					modelRegistry: ModelRegistry;
					message: string | undefined;
				}) => Promise<T> | T,
				modelPattern = flat.id,
			) =>
				withoutAmbientCredentials(async () => {
					const authStorage = createInMemoryAuthStorage();
					authStoragesToClose.push(authStorage);
					const modelRegistry = registryWith(authStorage, {});
					const { session, modelFallbackMessage } = await createAgentSession({
						cwd: tempDir,
						agentDir: tempDir,
						authStorage,
						modelRegistry,
						settings: Settings.isolated({ "retry.fallbackChains": { [flat.id]: chain } }),
						sessionManager: SessionManager.inMemory(),
						disableExtensionDiscovery: true,
						extensions: [],
						skills: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						enableMCP: false,
						enableLsp: false,
						skipPythonPreflight: true,
						rules: [],
						preloadedCustomToolPaths: [],
						toolNames: ["read"],
						modelPattern,
					});
					try {
						return await body({ session, modelRegistry, message: modelFallbackMessage });
					} finally {
						await session.dispose();
						vi.restoreAllMocks();
					}
				});
			const startWithChain = (chain: string[], modelPattern = flat.id) =>
				onChain(
					chain,
					({ session, message }) => ({
						started: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
						message,
					}),
					modelPattern,
				);

			test("starts on the first usable entry and says the refused model was not started", async () => {
				// `openai` is keyed and lists its other models but not this id, so only the unkeyed kilo copy matches.
				const { started, message } = await startWithChain([entrySelector]);
				expect(started).toBe(entrySelector);
				expect(message).toContain(`Model "${flat.id}" not started`);
				expect(message).toContain("served by its retry.fallbackChains entry");
			});

			test("still refuses where the chain is empty", async () => {
				const { started, message } = await startWithChain([]);
				expect([started, message]).toEqual([undefined, expect.stringContaining(`"${flat.id}" not found (`)]);
			});

			test("still refuses where every entry is unusable", async () => {
				const { started, message } = await startWithChain(["openai/gpt-planted-unserved-9", flat.id]);
				expect([started, message]).toEqual([undefined, expect.stringContaining(`"${flat.id}" not found (`)]);
			});

			/** A chat model of `anthropic`, which has no credentials here. */
			const unkeyedEntry = `anthropic/${getBundledModels("anthropic").find(model => model.id.startsWith("claude-"))?.id}`;

			test("passes over an entry without credentials to the first that has them", async () => {
				const { started, message } = await startWithChain([unkeyedEntry, entrySelector]);
				expect(started).toBe(entrySelector);
				expect(message).toContain(`Model "${flat.id}" not started`);
			});

			test("still refuses where no entry has credentials", async () => {
				const { started, message } = await startWithChain([unkeyedEntry]);
				expect([started, message]).toEqual([undefined, expect.stringContaining(`"${flat.id}" not found (`)]);
			});

			// The served entry is the selector's fallback, not the model the person asked for: the session's recovery
			// marks it (`servingModel.isFallback`), announces it once as `retry_fallback_applied`, and asks for the
			// selector again before each prompt.
			test("marks the served entry as a fallback and announces it on the first run only", async () => {
				const outcome = await onChain([entrySelector], async ({ session }) => {
					const applied: Array<{ from: string; to: string; role: string }> = [];
					session.subscribe(event => {
						if (event.type === "retry_fallback_applied") {
							applied.push({ from: event.from, to: event.to, role: event.role });
						}
					});
					const before = session.servingModel?.isFallback;
					const first = await promptModels(session, "first");
					const second = await promptModels(session, "second");
					return {
						before,
						after: session.servingModel?.isFallback,
						first,
						second,
						applied,
						recorded: session.sessionManager.getLastModelChange()?.fallbackOf?.selector,
					};
				});
				expect(outcome).toEqual({
					before: true,
					after: true,
					first: [entrySelector],
					second: [entrySelector],
					applied: [{ from: flat.id, to: entrySelector, role: flat.id }],
					recorded: flat.id,
				});
			});

			test("serves the requested selector again once its provider lists the model", async () => {
				const outcome = await onChain([entrySelector], async ({ session, modelRegistry }) => {
					const notices: string[] = [];
					session.subscribe(event => {
						if (event.type === "notice" && event.source === "model-router") notices.push(event.message);
					});
					const onFallback = await promptModels(session, "first");
					// `openai` now lists the id the selector names.
					const listed = { ...keyedEntry, id: bare, name: bare } as Model;
					const all = modelRegistry.getAll.bind(modelRegistry);
					const available = modelRegistry.getAvailable.bind(modelRegistry);
					vi.spyOn(modelRegistry, "getAll").mockImplementation(kind => [...all(kind), listed]);
					vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...available(kind), listed]);
					const restored = await promptModels(session, "second");
					return { onFallback, restored, isFallback: session.servingModel?.isFallback, notices };
				});
				expect(outcome).toEqual({
					onFallback: [entrySelector],
					restored: [flat.id],
					isFallback: false,
					notices: [expect.stringContaining(`Model "${flat.id}" is available again`)],
				});
			});

			/** A session started for `@review`, the role set to `role` with `chain` as its own chain, given to `body`. */
			const onRole = <T>(
				role: string,
				chain: string[],
				body: (context: {
					session: AgentSession;
					modelRegistry: ModelRegistry;
					message: string | undefined;
				}) => Promise<T> | T,
			) =>
				withoutAmbientCredentials(async () => {
					const authStorage = createInMemoryAuthStorage();
					authStoragesToClose.push(authStorage);
					const modelRegistry = registryWith(authStorage, {});
					const { session, modelFallbackMessage } = await createAgentSession({
						cwd: tempDir,
						agentDir: tempDir,
						authStorage,
						modelRegistry,
						settings: Settings.isolated({
							modelRoles: { review: role },
							"retry.fallbackChains": { review: chain },
						}),
						sessionManager: SessionManager.inMemory(),
						disableExtensionDiscovery: true,
						extensions: [],
						skills: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						enableMCP: false,
						enableLsp: false,
						skipPythonPreflight: true,
						rules: [],
						preloadedCustomToolPaths: [],
						toolNames: ["read"],
						modelPattern: "@review",
					});
					try {
						return await body({ session, modelRegistry, message: modelFallbackMessage });
					} finally {
						await session.dispose();
						vi.restoreAllMocks();
					}
				});

			// 84bc4f23's control "a role with its own chain still serves it, unchanged": a role whose model is refused
			// still serves its chain, now as the role selector's fallback, like every other path.
			test("a role whose model is refused serves its chain as the role selector's fallback", async () => {
				const outcome = await onRole(flat.id, [entrySelector], async ({ session, message }) => {
					const applied: Array<{ from: string; to: string; role: string }> = [];
					session.subscribe(event => {
						if (event.type === "retry_fallback_applied") {
							applied.push({ from: event.from, to: event.to, role: event.role });
						}
					});
					const started = session.model ? `${session.model.provider}/${session.model.id}` : undefined;
					const isFallback = session.servingModel?.isFallback;
					const first = await promptModels(session, "first");
					const second = await promptModels(session, "second");
					return {
						started,
						message,
						isFallback,
						recorded: session.sessionManager.getLastModelChange()?.fallbackOf?.selector,
						first,
						second,
						applied,
					};
				});
				expect(outcome).toEqual({
					started: entrySelector,
					message: expect.stringContaining('Model "@review" not started ('),
					isFallback: true,
					recorded: "@review",
					first: [entrySelector],
					second: [entrySelector],
					applied: [{ from: "@review", to: entrySelector, role: "review" }],
				});
			});

			test("a refused role returns to its model once its provider lists it", async () => {
				const outcome = await onRole(flat.id, [entrySelector], async ({ session, modelRegistry }) => {
					const onFallback = await promptModels(session, "first");
					const listed = { ...keyedEntry, id: bare, name: bare } as Model;
					const all = modelRegistry.getAll.bind(modelRegistry);
					const available = modelRegistry.getAvailable.bind(modelRegistry);
					vi.spyOn(modelRegistry, "getAll").mockImplementation(kind => [...all(kind), listed]);
					vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...available(kind), listed]);
					const restored = await promptModels(session, "second");
					return { onFallback, restored, isFallback: session.servingModel?.isFallback };
				});
				expect(outcome).toEqual({ onFallback: [entrySelector], restored: [flat.id], isFallback: false });
			});

			test("a role whose model is not refused keeps its chain as its own candidates, unmarked", async () => {
				// The control: the role's model is one the catalog lacks, no other provider's copy.
				const outcome = await onRole("openai/gpt-planted-unserved-9", [entrySelector], ({ session, message }) => ({
					started: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
					message,
					isFallback: session.servingModel?.isFallback,
				}));
				expect(outcome).toEqual({ started: entrySelector, message: undefined, isFallback: false });
			});

			// A selector whose model has no credentials, and is no other provider's copy: `anthropic/<id>` with
			// `anthropic` unkeyed. Its own chain names a keyed `openai` model, and the session runs on another keyed one.
			describe("a model without credentials", () => {
				const [startModel, chainModel] = getBundledModels("openai").filter(
					model => model.id.startsWith("gpt-") && !/[:@]/.test(model.id) && model.id !== bare,
				);
				const claude = getBundledModels("anthropic").find(model => model.id.startsWith("claude-"));
				if (!startModel || !chainModel || !claude) throw new Error("Expected bundled openai and anthropic models");
				const keyless = `anthropic/${claude.id}`;
				const chainEntry = `openai/${chainModel.id}`;
				const startSelector = `openai/${startModel.id}`;
				/** A session started for `modelPattern`, `chain` configured for the keyless selector, given to `body`. */
				const onKeyless = <T>(
					chain: string[],
					body: (session: AgentSession, settings: Settings) => Promise<T> | T,
					options: { modelPattern?: string; settings?: Record<string, unknown> } = {},
				) =>
					withoutAmbientCredentials(async () => {
						const authStorage = createInMemoryAuthStorage();
						authStoragesToClose.push(authStorage);
						const modelRegistry = registryWith(authStorage, {});
						const settings = Settings.isolated({
							"retry.fallbackChains": { [keyless]: chain },
							...options.settings,
						});
						const { session } = await createAgentSession({
							cwd: tempDir,
							agentDir: tempDir,
							authStorage,
							modelRegistry,
							settings,
							sessionManager: SessionManager.inMemory(),
							disableExtensionDiscovery: true,
							extensions: [],
							skills: [],
							contextFiles: [],
							promptTemplates: [],
							slashCommands: [],
							enableMCP: false,
							enableLsp: false,
							skipPythonPreflight: true,
							rules: [],
							preloadedCustomToolPaths: [],
							toolNames: ["read"],
							modelPattern: options.modelPattern ?? startSelector,
						});
						try {
							return await body(session, settings);
						} finally {
							await session.dispose();
							vi.restoreAllMocks();
						}
					});
				/** Runs `command` at a session started on `startSelector`; reports the model, the armed target and the output. */
				const typed = (command: string, chain: string[]) =>
					onKeyless(chain, async (session, settings) => {
						const output: string[] = [];
						await executeAcpBuiltinSlashCommand(command, {
							session,
							sessionManager: session.sessionManager,
							settings,
							cwd: tempDir,
							output: (text: string) => {
								output.push(text);
							},
							refreshCommands: () => {},
							reloadPlugins: async () => {},
						});
						const prewalk = session.getPrewalkState()?.target;
						return {
							model: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
							prewalk: prewalk ? `${prewalk.provider}/${prewalk.id}` : undefined,
							isFallback: session.servingModel?.isFallback,
							output,
						};
					});
				const notice = `Model "${keyless}" not started (${keyless} has no credentials); served by its retry.fallbackChains entry`;

				test("`/model` serves the selector's chain entry, marked", async () => {
					const { model, isFallback, output } = await typed(`/model ${keyless}`, [chainEntry]);
					expect({ model, isFallback, output }).toEqual({
						model: chainEntry,
						isFallback: true,
						output: [notice, `Model set to ${chainEntry}.`],
					});
				});

				test("`/switch` serves the selector's chain entry, marked", async () => {
					const { model, isFallback, output } = await typed(`/switch ${keyless}`, [chainEntry]);
					expect({ model, isFallback, output }).toEqual({
						model: chainEntry,
						isFallback: true,
						output: [notice, `Session-only model: ${chainEntry}.`],
					});
				});

				test("`/prewalk` arms the selector's chain entry", async () => {
					const { prewalk, output } = await typed(`/prewalk ${keyless}`, [chainEntry]);
					expect(prewalk).toBe(chainEntry);
					expect(output[0]).toBe(notice);
				});

				test("a configured prewalk target arms the selector's chain entry", async () => {
					const armed = await onKeyless(
						[chainEntry],
						async session => {
							await session.newSession();
							const target = session.getPrewalkState()?.target;
							return target ? `${target.provider}/${target.id}` : undefined;
						},
						{ settings: { "prewalk.into": keyless, "prewalk.enabled": true } },
					);
					expect(armed).toBe(chainEntry);
				});

				test("`/model` keeps No API key where the chain is empty", async () => {
					// The control: nothing to serve, so the refusal stands and the session keeps its model.
					const { model, output } = await typed(`/model ${keyless}`, []);
					expect(model).toBe(startSelector);
					expect(output.join("\n")).toContain(`No API key for ${keyless}`);
				});

				test("startup passes over the model to its chain entry and marks it a fallback", async () => {
					const outcome = await onKeyless(
						[chainEntry],
						async session => {
							const applied: Array<{ from: string; to: string }> = [];
							session.subscribe(event => {
								if (event.type === "retry_fallback_applied") applied.push({ from: event.from, to: event.to });
							});
							const requests = await promptModels(session, "first");
							return { requests, isFallback: session.servingModel?.isFallback, applied };
						},
						{ modelPattern: keyless },
					);
					expect(outcome).toEqual({
						requests: [chainEntry],
						isFallback: true,
						applied: [{ from: expect.stringContaining(keyless), to: chainEntry }],
					});
				});
			});

			// `--prewalk-into` and `prewalk.into` at launch reach `resolvePrewalkTarget` (main.ts, and sdk.ts for a
			// target deferred until extensions load), not the session's own resolution, so they read the target's
			// chain there too. `openai` is keyed and lists its other models; the chain's entry is a keyed `anthropic`
			// model, and the session starts on another one.
			describe("a prewalk target at launch", () => {
				const [startModel, chainModel] = getBundledModels("anthropic").filter(model =>
					model.id.startsWith("claude-"),
				);
				if (!startModel || !chainModel) throw new Error("Expected two bundled anthropic chat models");
				const chainEntry = `anthropic/${chainModel.id}`;
				const startSelector = `anthropic/${startModel.id}`;
				/**
				 * The prewalk target a session armed under `settingsValues`, its prewalk warnings, and the selector its
				 * fallback asks for again (`Prewalk.fallbackOf.selector`).
				 */
				const launchWith = (
					settingsValues: Record<string, unknown>,
					start: (context: {
						modelRegistry: ModelRegistry;
						settings: Settings;
					}) => Promise<Partial<Parameters<typeof createAgentSession>[0]>>,
				) =>
					withoutAmbientCredentials(async () => {
						const authStorage = createInMemoryAuthStorage();
						authStoragesToClose.push(authStorage);
						const modelRegistry = registryWith(authStorage, {});
						authStorage.keys.setRuntime("anthropic", "anthropic-key");
						const settings = Settings.isolated(settingsValues);
						const warnings: string[] = [];
						const { session } = await createAgentSession({
							...(await start({ modelRegistry, settings })),
							cwd: tempDir,
							agentDir: tempDir,
							authStorage,
							modelRegistry,
							settings,
							sessionManager: SessionManager.inMemory(),
							onPrewalkWarning: warning => warnings.push(warning),
							disableExtensionDiscovery: true,
							extensions: [],
							skills: [],
							contextFiles: [],
							promptTemplates: [],
							slashCommands: [],
							enableMCP: false,
							enableLsp: false,
							skipPythonPreflight: true,
							rules: [],
							preloadedCustomToolPaths: [],
							toolNames: ["read"],
						});
						try {
							const state = session.getPrewalkState();
							const target = state?.target;
							return {
								armed: target ? `${target.provider}/${target.id}` : undefined,
								warnings,
								asksAgainFor: state?.fallbackOf?.selector,
							};
						} finally {
							await session.dispose();
							vi.restoreAllMocks();
						}
					});
				/** {@link launchWith}, with `chain` configured for the refused selector. */
				const launch = (chain: string[], start: Parameters<typeof launchWith>[1]) =>
					launchWith({ "retry.fallbackChains": { [flat.id]: chain } }, start);
				const deferred = async () => ({
					modelPattern: startSelector,
					deferredPrewalk: { target: flat.id, patterns: [flat.id] },
				});
				const cli = async ({ modelRegistry, settings }: { modelRegistry: ModelRegistry; settings: Settings }) =>
					buildCliSessionOptions(
						parseArgs(["--model", startSelector, "--prewalk-into", flat.id]),
						[],
						SessionManager.inMemory(),
						modelRegistry,
						settings,
					);

				test("a deferred target arms the chain's entry and says the refused model was not started", async () => {
					const { armed, warnings } = await launch([chainEntry], deferred);
					expect(armed).toBe(chainEntry);
					expect(warnings).toEqual([expect.stringContaining(`Model "${flat.id}" not started`)]);
				});

				test("`--prewalk-into` arms the chain's entry", async () => {
					const { armed } = await launch([chainEntry], cli);
					expect(armed).toBe(chainEntry);
				});

				test("a deferred target still arms nothing where the chain is empty", async () => {
					const { armed, warnings } = await launch([], deferred);
					expect(armed).toBeUndefined();
					expect(warnings).toEqual([expect.stringContaining(`prewalk disabled — Model "${flat.id}" not found`)]);
				});

				/** The plan-yolo hand-off `buildSessionOptions` gives `--plan-yolo --plan-yolo-into <refused selector>`. */
				const planYoloInto = (chain: string[]) =>
					withoutAmbientCredentials(async () => {
						const authStorage = createInMemoryAuthStorage();
						authStoragesToClose.push(authStorage);
						const modelRegistry = registryWith(authStorage, {});
						authStorage.keys.setRuntime("anthropic", "anthropic-key");
						try {
							const options = await buildCliSessionOptions(
								parseArgs(["--model", startSelector, "--plan-yolo", "--plan-yolo-into", flat.id]),
								[],
								SessionManager.inMemory(),
								modelRegistry,
								Settings.isolated({ "retry.fallbackChains": { [flat.id]: chain } }),
							);
							const target = options.planYolo?.target;
							return {
								target: target ? `${target.provider}/${target.id}` : undefined,
								fallbackOf: options.planYolo?.fallbackOf?.selector,
							};
						} catch (error) {
							return { error: error instanceof Error ? error.message : String(error) };
						}
					});

				test("`--plan-yolo-into` hands off to the chain's entry, as the selector's fallback", async () => {
					expect(await planYoloInto([chainEntry])).toEqual({ target: chainEntry, fallbackOf: flat.id });
				});

				test("`--plan-yolo-into` still refuses where the chain is empty", async () => {
					expect(await planYoloInto([])).toEqual({
						error: expect.stringContaining(`Model "${flat.id}" not found`),
					});
				});

				/**
				 * The target `--model <startSelector> --prewalk-into <target>` arms, where `role` names the refused selector
				 * and its chain names `chainEntry`: `--model` rewrites the session's `default`, so a `default` target must
				 * be read as the launch read it. Reports the armed target and the selector the session asks for again.
				 */
				const launchRoleTarget = (target: string, role: string) =>
					launchWith(
						{ modelRoles: { [role]: flat.id }, "retry.fallbackChains": { [role]: [chainEntry] } },
						async ({ modelRegistry, settings }) =>
							buildCliSessionOptions(
								parseArgs(["--model", startSelector, "--prewalk-into", target]),
								[],
								SessionManager.inMemory(),
								modelRegistry,
								settings,
							),
					).then(({ armed, asksAgainFor }) => ({ armed, asksAgainFor }));

				for (const target of ["@default", "default"]) {
					test(`\`--prewalk-into ${target}\` with \`--model\` arms the default role's chain entry`, async () => {
						expect(await launchRoleTarget(target, "default")).toEqual({
							armed: chainEntry,
							asksAgainFor: flat.id,
						});
					});
				}

				test("`--prewalk-into @review` arms the review role's chain entry", async () => {
					// The control: `--model` leaves `review` as it was, so the role reads the same either way.
					expect(await launchRoleTarget("@review", "review")).toEqual({
						armed: chainEntry,
						asksAgainFor: "@review",
					});
				});

				test("a deferred `@default` target arms the default role's chain entry as the launch read it", async () => {
					const { armed, asksAgainFor } = await launchWith(
						{ modelRoles: { default: startSelector }, "retry.fallbackChains": { default: [chainEntry] } },
						async ({ settings }) => ({
							modelPattern: startSelector,
							deferredPrewalk: {
								target: "@default",
								patterns: [flat.id],
								roleLookup: {
									getModelRole: (role: string) => (role === "default" ? flat.id : settings.getModelRole(role)),
								},
							},
						}),
					);
					expect({ armed, asksAgainFor }).toEqual({ armed: chainEntry, asksAgainFor: flat.id });
				});

				// A role that names the default role (`review = @default`) reads `default` as the launch read it too, and
				// the session asks again for that, not for `@review`, which the settings `--model` rewrote now expand to
				// `--model`'s model.
				test("`--prewalk-into @review`, where review names `@default`, arms and asks again for the default role as the launch read it", async () => {
					const { armed, asksAgainFor } = await launchWith(
						{
							modelRoles: { review: "@default", default: flat.id },
							"retry.fallbackChains": { review: [chainEntry] },
						},
						async ({ modelRegistry, settings }) =>
							buildCliSessionOptions(
								parseArgs(["--model", startSelector, "--prewalk-into", "@review"]),
								[],
								SessionManager.inMemory(),
								modelRegistry,
								settings,
							),
					);
					expect({ armed, asksAgainFor }).toEqual({ armed: chainEntry, asksAgainFor: flat.id });
				});

				// A role whose model is on a disabled provider keeps the refusal a typed role target keeps: its chain is
				// not walked, and the warning names the disabled provider, as on 1043060344aa.
				describe("a role target on a disabled provider", () => {
					const google = getBundledModels("google").find(model => model.id.startsWith("gemini-"));
					if (!google) throw new Error("Expected a bundled google gemini model");
					/** What `--model <startSelector> --prewalk-into <target>` arms, and its launch warnings. */
					const launchDisabled = (target: string, role: string, disabledProviders: string[]) => {
						const launchWarnings: string[] = [];
						return launchWith(
							{
								modelRoles: { [role]: `google/${google.id}` },
								"retry.fallbackChains": { [role]: [chainEntry] },
								disabledProviders,
							},
							async ({ modelRegistry, settings }) =>
								buildCliSessionOptions(
									parseArgs(["--model", startSelector, "--prewalk-into", target]),
									[],
									SessionManager.inMemory(),
									modelRegistry,
									settings,
									warning => launchWarnings.push(warning),
								),
						).then(({ armed }) => ({ armed, warnings: launchWarnings }));
					};

					for (const [target, role] of [
						["@default", "default"],
						["default", "default"],
						["@review", "review"],
					]) {
						test(`\`--prewalk-into ${target}\` keeps prewalk disabled`, async () => {
							expect(await launchDisabled(target, role, ["google"])).toEqual({
								armed: undefined,
								warnings: ['prewalk disabled — provider "google" is disabled'],
							});
						});
					}

					test("`--prewalk-into @review` serves the chain where nothing is disabled", async () => {
						// The control: the role's google model has no credentials, so with google enabled the chain serves.
						const { armed } = await launchDisabled("@review", "review", []);
						expect(armed).toBe(chainEntry);
					});
				});

				// A `default` role that is a list, captured at launch: its chain serves while none of its models can, and
				// the session returns to the list's first model once it can, asked for as a list, not as one selector.
				describe("a captured role list", () => {
					const listValue = "anthropic/claude-sonnet-4-5,anthropic/review-original-absent-42";
					const openaiStart = getBundledModels("openai").find(
						model => model.id.startsWith("gpt-") && model.id !== "gpt-4" && !/[:@]/.test(model.id),
					);
					if (!openaiStart) throw new Error("Expected a bundled openai chat model");
					const startOpenai = `openai/${openaiStart.id}`;
					/**
					 * `--model <openai> --prewalk-into <target>`, `default` the list, its chain `[openai/gpt-4]`, anthropic
					 * without credentials: one prompt that writes a file (the handoff), then anthropic gets credentials, then
					 * one more prompt. Reports each prompt's requests and the second answer's attribution.
					 */
					const handOffThenCredentials = (target: string, defaultValue = listValue) =>
						withoutAmbientCredentials(async () => {
							const authStorage = createInMemoryAuthStorage();
							authStoragesToClose.push(authStorage);
							const modelRegistry = registryWith(authStorage, {});
							const settings = Settings.isolated({
								modelRoles: { default: defaultValue },
								"retry.fallbackChains": { default: ["openai/gpt-4"] },
							});
							const options = await buildCliSessionOptions(
								parseArgs(["--model", startOpenai, "--prewalk-into", target]),
								[],
								SessionManager.inMemory(tempDir),
								modelRegistry,
								settings,
								() => {},
							);
							const { session } = await createAgentSession({
								...options,
								cwd: tempDir,
								agentDir: tempDir,
								authStorage,
								modelRegistry,
								settings,
								// The session's working directory is `tempDir`, so the write below lands there, not in the package.
								sessionManager: SessionManager.inMemory(tempDir),
								disableExtensionDiscovery: true,
								extensions: [],
								skills: [],
								contextFiles: [],
								promptTemplates: [],
								slashCommands: [],
								enableMCP: false,
								enableLsp: false,
								skipPythonPreflight: true,
								rules: [],
								preloadedCustomToolPaths: [],
								toolNames: ["read", "write"],
							});
							try {
								if (!schedulerClockMocked) {
									mockSchedulerWaitWithClock();
									schedulerClockMocked = true;
								}
								const requests: string[] = [];
								let wrote = false;
								const mock = createMockModel();
								session.agent.streamFn = (model, context, streamOptions) => {
									requests.push(`${model.provider}/${model.id}`);
									mock.push(
										wrote
											? { content: ["done"] }
											: {
													content: [
														{
															type: "toolCall",
															id: "write-1",
															name: "write",
															arguments: { path: path.join(tempDir, "notes.txt"), content: "notes\n" },
														},
													],
													stopReason: "toolUse",
												},
									);
									wrote = true;
									return mock.stream(model, context, streamOptions);
								};
								await session.prompt("Write the notes");
								await session.waitForIdle();
								const first = requests.splice(0);
								authStorage.keys.setRuntime("anthropic", "anthropic-key");
								await session.prompt("Continue");
								await session.waitForIdle();
								return { first, second: requests.splice(0), isFallback: session.servingModel?.isFallback };
							} finally {
								await session.dispose();
								vi.restoreAllMocks();
							}
						});

					for (const target of ["@default", "default"]) {
						test(`\`--prewalk-into ${target}\` returns to the list's first model once it has credentials`, async () => {
							expect(await handOffThenCredentials(target)).toEqual({
								first: [startOpenai, "openai/gpt-4"],
								second: ["anthropic/claude-sonnet-4-5"],
								isFallback: false,
							});
						});
					}

					test("`--prewalk-into @default` naming one model returns to it once it has credentials", async () => {
						// The control: a `default` of one model, saved and asked for as one selector, returned before too.
						expect(await handOffThenCredentials("@default", "anthropic/claude-sonnet-4-5")).toEqual({
							first: [startOpenai, "openai/gpt-4"],
							second: ["anthropic/claude-sonnet-4-5"],
							isFallback: false,
						});
					});
				});
			});

			// `--model <refused selector>:<level>` (`omp -p` takes the same path): the generic not-found result carries no
			// refused copy, and the colon used to stop the launch before the chain was read. A valid suffix keeps its
			// level through the deferred selection; an invalid one still stops the launch.
			describe("a refused selector with a thinking suffix at launch", () => {
				const [chainModel] = getBundledModels("anthropic").filter(model => model.id.startsWith("claude-"));
				if (!chainModel) throw new Error("Expected a bundled anthropic chat model");
				const chainEntry = `anthropic/${chainModel.id}`;
				/** The model and thinking level `--model <model>` starts on, or the launch's exit codes and error output. */
				const cliStart = (model: string, provider?: string) =>
					withoutAmbientCredentials(async () => {
						const authStorage = createInMemoryAuthStorage();
						authStoragesToClose.push(authStorage);
						const modelRegistry = registryWith(authStorage, {});
						authStorage.keys.setRuntime("anthropic", "anthropic-key");
						const settings = Settings.isolated({ "retry.fallbackChains": { [flat.id]: [chainEntry] } });
						const exits: number[] = [];
						const errors: string[] = [];
						vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => {
							exits.push(code ?? 0);
							throw new Error(`launch exited with ${code}`);
						});
						vi.spyOn(process.stderr, "write").mockImplementation(((text: string | Uint8Array) => {
							errors.push(String(text));
							return true;
						}) as typeof process.stderr.write);
						try {
							const options = await buildCliSessionOptions(
								parseArgs([...(provider ? ["--provider", provider] : []), "--model", model]),
								[],
								SessionManager.inMemory(),
								modelRegistry,
								settings,
							);
							vi.restoreAllMocks();
							const { session } = await createAgentSession({
								...options,
								cwd: tempDir,
								agentDir: tempDir,
								authStorage,
								modelRegistry,
								settings,
								sessionManager: SessionManager.inMemory(),
								disableExtensionDiscovery: true,
								extensions: [],
								skills: [],
								contextFiles: [],
								promptTemplates: [],
								slashCommands: [],
								enableMCP: false,
								enableLsp: false,
								skipPythonPreflight: true,
								rules: [],
								preloadedCustomToolPaths: [],
								toolNames: ["read"],
							});
							try {
								return {
									started: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
									thinking: String(session.configuredThinkingLevel()),
									isFallback: session.servingModel?.isFallback,
								};
							} finally {
								await session.dispose();
							}
						} catch {
							return { exits, error: errors.join("") };
						} finally {
							vi.restoreAllMocks();
						}
					});

				for (const level of ["high", "auto"] as const) {
					test(`\`--model <selector>:${level}\` starts on the chain's entry at that level`, async () => {
						expect(await cliStart(`${flat.id}:${level}`)).toEqual({
							started: chainEntry,
							thinking: level,
							isFallback: true,
						});
					});
				}

				test("`--model <selector>:<invalid level>` still stops the launch", async () => {
					// The control: an invalid thinking suffix is no selector to defer.
					const outcome = await cliStart(`${flat.id}:bogus`);
					expect(outcome).toEqual({ exits: [1], error: expect.stringContaining("bogus") });
				});

				// `--provider openai` with a model that already names `openai/`: the selector is `openai/<id>`, never
				// `openai/openai/<id>`, for the refused-copy check as for the deferral.
				for (const level of ["high", "auto"] as const) {
					test(`\`--provider openai --model <selector>:${level}\` starts on the chain's entry at that level`, async () => {
						expect(await cliStart(`${flat.id}:${level}`, "openai")).toEqual({
							started: chainEntry,
							thinking: level,
							isFallback: true,
						});
					});
				}

				test("`--provider openai --model <id>:high` without the prefix starts on the chain's entry", async () => {
					// The control: the unprefixed id already worked.
					expect(await cliStart(`${flat.id.slice("openai/".length)}:high`, "openai")).toEqual({
						started: chainEntry,
						thinking: "high",
						isFallback: true,
					});
				});
			});

			// A launch prewalk target and a typed `/prewalk` decide a target the same way, by construction: both resolve
			// it through `resolvePrewalkSelector` (a list entry by entry, each through `resolveTypedModelSelector`), the
			// launch with the role as the launch read it. Each case goes through the launch (live, and deferred until
			// extensions load) and through `/prewalk` at a session; every pair must agree on the armed model and the kind
			// of message, and give the case's expected outcome. `openai` is keyed and lists its other models; the chain
			// names keyed openai/gpt-4-turbo; the launch passes `--model openai/gpt-4`, which rewrites `default`.
			describe("a role target decided the same at launch and typed", () => {
				const gemini = getBundledModels("google").find(model => model.id.startsWith("gemini-"));
				if (!gemini) throw new Error("Expected a bundled google gemini model");
				const chainEntry = "openai/gpt-4-turbo";
				const start = "openai/gpt-4";
				const keyed = "anthropic/claude-fable-5";
				const keyless = `google/${gemini.id}`;
				if (!getBundledModel("cursor", "default" as never))
					throw new Error("Expected a bundled cursor/default model");
				if (!getBundledModels("kilo").some(model => model.id === keyed))
					throw new Error(`Expected kilo to list ${keyed}`);
				interface RoleShape {
					name: string;
					value: string;
					disabledProviders: string[];
					keys: string[];
					/**
					 * What every path must give: the chain's entry with its notice, or nothing with "provider disabled". A
					 * refused copy is a match the chain serves, as a model without credentials is; "provider disabled"
					 * is only for a role whose matches are all on disabled providers.
					 */
					expected: "chain served" | "provider disabled";
				}
				const shapes: RoleShape[] = [
					{
						name: "absent id on a disabled provider",
						value: "google/absent-model-xyz-42",
						disabledProviders: ["google"],
						keys: [],
						expected: "chain served",
					},
					{
						name: "disabled match, enabled uncredentialed copy",
						value: "claude-fable-5-1",
						disabledProviders: ["anthropic"],
						keys: [],
						expected: "chain served",
					},
					{
						name: "keyed model on a disabled provider",
						value: keyed,
						disabledProviders: ["anthropic"],
						keys: ["anthropic"],
						expected: "provider disabled",
					},
					{
						name: "keyless model on an enabled provider",
						value: keyless,
						disabledProviders: [],
						keys: [],
						expected: "chain served",
					},
					{
						name: "mixed: disabled keyed, then keyless",
						value: `${keyed},${keyless}`,
						disabledProviders: ["anthropic"],
						keys: ["anthropic"],
						expected: "chain served",
					},
					{
						name: "mixed: keyless, then disabled keyed",
						value: `${keyless},${keyed}`,
						disabledProviders: ["anthropic"],
						keys: ["anthropic"],
						expected: "chain served",
					},
					{
						name: "mixed: refused copy, then disabled keyed",
						value: `${flat.id},${keyed}`,
						disabledProviders: ["anthropic"],
						keys: ["anthropic"],
						expected: "chain served",
					},
					{
						name: "mixed: disabled keyed, then refused copy",
						value: `${keyed},${flat.id}`,
						disabledProviders: ["anthropic"],
						keys: ["anthropic"],
						expected: "chain served",
					},
					// With cursor keyed, `cursor/default` is a model with credentials whose id is the bare word `default`:
					// a bare `default` target is still the role, as at launch before 7df7a994.
					{
						name: "a credentialed model whose id is the bare role name",
						value: keyless,
						disabledProviders: [],
						keys: ["cursor"],
						expected: "chain served",
					},
					// Aggregators (kilo, openrouter, vercel-ai-gateway) list `anthropic/claude-fable-5` too, but a provider-qualified
					// pattern is locked to its provider: their rows are no refused copy, so the role's only match is on the
					// disabled provider.
					{
						name: "a model its disabled provider and aggregators list, no key",
						value: keyed,
						disabledProviders: ["anthropic"],
						keys: [],
						expected: "provider disabled",
					},
				];
				const spellings = [
					{ target: "@default", role: "default" },
					{ target: "default", role: "default" },
					{ target: "@review", role: "review" },
				];
				type Path = "launch" | "deferred" | "typed";
				/** The kind of message a prewalk outcome gave. */
				const kindOf = (messages: string[]): string => {
					const text = messages.join("\n").toLowerCase();
					if (text.includes("served by its retry.fallbackchains entry")) return "chain served";
					if (text.includes("is disabled")) return "provider disabled";
					if (text.includes("no api key")) return "no API key";
					if (text.includes("not found")) return "not found";
					return "none";
				};
				const sessionOptions = {
					cwd: tempDir,
					agentDir: tempDir,
					disableExtensionDiscovery: true,
					extensions: [],
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					skipPythonPreflight: true,
					rules: [],
					preloadedCustomToolPaths: [],
					toolNames: ["read"],
				};
				/** A prewalk target, the settings it is decided under, and what every path must give. */
				interface PrewalkCase {
					/** The row's first column. */
					name: string;
					target: string;
					/** `modelRoles` as the launch reads them, before `--model` rewrites `default`. */
					roles: Record<string, string>;
					chains: Record<string, string[]>;
					disabledProviders: string[];
					keys: string[];
					/** What every prewalk path must arm and the kind of message it must give, as `<armed>, <kind>`. */
					expected: string;
					/**
					 * The target is a role alias, which `--model <target>` and the stdio gateway serve too: `--model`'s first
					 * request, and the gateway's first candidate with credentials, must be `expected`'s model (`none`: the
					 * launch stops, the gateway has no candidate).
					 */
					aliasPaths?: boolean;
					/** After the prewalk handoff, `provider` gains credentials, and the next request must go to `model`. */
					returnsTo?: { provider: string; model: string };
					/**
					 * `--model <target>` once each `failing` model answers 429, and again once each answers 503: its
					 * requests, in order, must be `requests` (the order a literal `provider/id` role with the same chains
					 * walks).
					 */
					failover?: { failing: string[]; requests: string[] };
					/**
					 * The target names `runtime-provider`, which only `providerExtension` registers: every path loads it, and
					 * the launch (`buildCliSessionOptions`, main.ts) must defer the target until extensions load and resolve
					 * it through main.ts' own `deferredPrewalk`.
					 */
					extension?: boolean;
					/**
					 * The armed target's thinking level and the selector the session asks for again before each prompt
					 * (`fallbackOf.selector`), as `<level>, asks again for <selector>`: `typed` for `/prewalk`, `launch` for
					 * the launch and the deferred launch, where it differs (else `typed` on every path, which must agree).
					 */
					detail?: { typed: string; launch?: string };
					/** Further settings for every path (`modelProviderOrder`, ...). */
					settings?: Record<string, unknown>;
				}
				/** The two runtime failures a failover row runs, as a provider's error reads. */
				const runtimeFailures = [
					{ status: 429, error: "429 rate_limit_error: rate limit exceeded" },
					{ status: 503, error: "overloaded_error: provider returned error 503" },
				] as const;
				/** A case's credentials and settings; `rewriteDefault` reads `default` as `--model openai/gpt-4` rewrote it. */
				const caseSetup = (prewalkCase: PrewalkCase, rewriteDefault: boolean) => {
					const authStorage = createInMemoryAuthStorage();
					authStoragesToClose.push(authStorage);
					const modelRegistry = registryWith(authStorage, {});
					for (const provider of prewalkCase.keys) authStorage.keys.setRuntime(provider, `${provider}-key`);
					const roles = { ...prewalkCase.roles };
					if (rewriteDefault && roles.default !== undefined) roles.default = start;
					const settings = Settings.isolated({
						modelRoles: roles,
						"retry.fallbackChains": prewalkCase.chains,
						disabledProviders: prewalkCase.disabledProviders,
						...(prewalkCase.failover
							? { "retry.enabled": true, "retry.baseDelayMs": 1, "retry.maxRetries": 1 }
							: {}),
						...prewalkCase.settings,
					});
					return { authStorage, modelRegistry, settings };
				};
				/**
				 * One prompt that writes a file (the prewalk handoff to the armed target), then `provider` gains
				 * credentials: the model the next prompt asks.
				 */
				const handOffThenCredentials = async (
					session: AgentSession,
					authStorage: AuthStorage,
					provider: string,
				) => {
					if (!schedulerClockMocked) {
						mockSchedulerWaitWithClock();
						schedulerClockMocked = true;
					}
					const requests: string[] = [];
					let wrote = false;
					const mock = createMockModel();
					session.agent.streamFn = (model, context, streamOptions) => {
						requests.push(`${model.provider}/${model.id}`);
						mock.push(
							wrote
								? { content: ["done"] }
								: {
										content: [
											{
												type: "toolCall",
												id: "write-1",
												name: "write",
												arguments: { path: path.join(tempDir, "notes.txt"), content: "notes\n" },
											},
										],
										stopReason: "toolUse",
									},
						);
						wrote = true;
						return mock.stream(model, context, streamOptions);
					};
					await session.prompt("Write the notes");
					await session.waitForIdle();
					requests.length = 0;
					authStorage.keys.setRuntime(provider, `${provider}-key`);
					await session.prompt("Continue");
					await session.waitForIdle();
					return requests[0] ?? "none";
				};
				/**
				 * What `path` arms for a case's target and the kind of message it gave; with `returnsTo`, the model the
				 * session asks after the handoff once that provider has credentials; for the launch, whether main.ts deferred
				 * the target until extensions load.
				 */
				const decide = (prewalkCase: PrewalkCase, path: Path) =>
					withoutAmbientCredentials(async () => {
						// The deferred launch runs after `--model` rewrote `default`.
						const { authStorage, modelRegistry, settings } = caseSetup(prewalkCase, path === "deferred");
						const messages: string[] = [];
						let options: Partial<Parameters<typeof createAgentSession>[0]>;
						if (path === "launch") {
							options = await buildCliSessionOptions(
								parseArgs(["--model", start, "--prewalk-into", prewalkCase.target]),
								[],
								SessionManager.inMemory(tempDir),
								modelRegistry,
								settings,
								warning => messages.push(warning),
							);
						} else if (path === "deferred") {
							// What main.ts hands the deferred launch: the target's patterns, and the roles as the launch read
							// them (`default` before `--model` rewrote it, every other role live).
							const roleLookup = {
								getModelRole: (name: string) =>
									name === "default" ? prewalkCase.roles.default : settings.getModelRole(name),
							};
							const { target } = prewalkCase;
							const targetSelector = target === "default" ? (prewalkCase.roles.default ?? target) : target;
							const configured = resolveConfiguredModelPatterns(targetSelector, roleLookup);
							options = {
								modelPattern: start,
								deferredPrewalk: {
									target,
									patterns: configured.length > 0 ? configured : [targetSelector],
									roleLookup,
								},
							};
						} else {
							options = { modelPattern: start };
						}
						const { session } = await createAgentSession({
							...options,
							...sessionOptions,
							extensions: prewalkCase.extension ? [providerExtension] : [],
							toolNames: prewalkCase.returnsTo ? ["read", "write"] : ["read"],
							authStorage,
							modelRegistry,
							settings,
							sessionManager: SessionManager.inMemory(tempDir),
							onPrewalkWarning: warning => messages.push(warning),
						});
						try {
							if (path === "typed") {
								await executeAcpBuiltinSlashCommand(`/prewalk ${prewalkCase.target}`, {
									session,
									sessionManager: session.sessionManager,
									settings,
									cwd: tempDir,
									output: (text: string) => {
										messages.push(text);
									},
									refreshCommands: () => {},
									reloadPlugins: async () => {},
								});
							}
							const state = session.getPrewalkState();
							const target = state?.target;
							const outcome = `${target ? `${target.provider}/${target.id}` : "none"}, ${kindOf(messages)}`;
							const detail = `${state?.thinkingLevel ?? "no level"}, asks again for ${state?.fallbackOf?.selector ?? "nothing"}`;
							const returned = prewalkCase.returnsTo
								? await handOffThenCredentials(session, authStorage, prewalkCase.returnsTo.provider)
								: undefined;
							return { outcome, detail, returned, deferredByMain: options.deferredPrewalk !== undefined };
						} finally {
							await session.dispose();
							vi.restoreAllMocks();
						}
					});
				/**
				 * The model `--model <target>`'s first request goes to (`none` where the launch stops); with `failure`, every
				 * request of the prompt, in order, while each `failing` model answers with `failure`.
				 */
				const servedAtLaunch = (prewalkCase: PrewalkCase, failure?: { failing: string[]; error: string }) =>
					withoutAmbientCredentials(async () => {
						const { authStorage, modelRegistry, settings } = caseSetup(prewalkCase, false);
						vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => {
							throw new Error(`launch exited with ${code}`);
						});
						vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
						let options: Partial<Parameters<typeof createAgentSession>[0]>;
						try {
							options = await buildCliSessionOptions(
								parseArgs(["--model", prewalkCase.target]),
								[],
								SessionManager.inMemory(tempDir),
								modelRegistry,
								settings,
							);
						} catch {
							return "none";
						} finally {
							vi.restoreAllMocks();
						}
						const { session } = await createAgentSession({
							...options,
							...sessionOptions,
							authStorage,
							modelRegistry,
							settings,
							sessionManager: SessionManager.inMemory(tempDir),
						});
						if (failure && !schedulerClockMocked) {
							mockSchedulerWaitWithClock();
							schedulerClockMocked = true;
						}
						const requests: string[] = [];
						try {
							const mock = createMockModel();
							session.agent.streamFn = (model, context, streamOptions) => {
								const requested = `${model.provider}/${model.id}`;
								requests.push(requested);
								mock.push(
									failure?.failing.includes(requested) ? { throw: failure.error } : { content: ["ok"] },
								);
								return mock.stream(model, context, streamOptions);
							};
							await session.prompt("hi");
							await session.waitForIdle();
							return failure ? requests.join(" → ") : (requests[0] ?? "no request");
						} catch (error) {
							const reason = `error: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
							return failure ? [...requests, reason].join(" → ") : reason;
						} finally {
							await session.dispose();
						}
					});
				/** The stdio gateway's first candidate with credentials for a case's target; `none` where it has none. */
				const gatewayServes = (prewalkCase: PrewalkCase) =>
					withoutAmbientCredentials(async () => {
						const { modelRegistry, settings } = caseSetup(prewalkCase, false);
						const served = selectorCandidates(prewalkCase.target, settings, modelRegistry).find(model =>
							modelRegistry.hasConfiguredAuth(model),
						);
						return served ? `${served.provider}/${served.id}` : "none";
					});
				/**
				 * Runs each case through the launch, the deferred launch and `/prewalk` (and, for a role alias, `--model`
				 * and the stdio gateway), prints the table, and fails on a path that disagrees with `/prewalk` or on any
				 * outcome other than the case's expected one.
				 */
				const expectSameOnEveryPath = async (cases: PrewalkCase[]) => {
					const rows: string[] = [];
					const disagreements: string[] = [];
					const unexpected: string[] = [];
					/** `typed` undefined: a path with no `/prewalk` counterpart, held to `expected` only. */
					const check = (
						label: string,
						path: string,
						outcome: string,
						typed: string | undefined,
						expected: string,
					) => {
						rows.push(`| ${label.replaceAll(" / ", " | ")} | ${path} | ${outcome} | ${typed ?? "—"} |`);
						if (typed !== undefined && outcome !== typed) disagreements.push(`${label} / ${path}`);
						if (outcome !== expected) unexpected.push(`${label} / ${path}: ${outcome}`);
					};
					for (const prewalkCase of cases) {
						const label = `${prewalkCase.name} / ${prewalkCase.target}`;
						const typed = await decide(prewalkCase, "typed");
						if (typed.outcome !== prewalkCase.expected) unexpected.push(`${label} / typed: ${typed.outcome}`);
						const returnsTo = prewalkCase.returnsTo?.model;
						if (returnsTo && typed.returned !== returnsTo) {
							unexpected.push(`${label} / typed, after credentials: ${typed.returned}`);
						}
						const { detail } = prewalkCase;
						if (detail && typed.detail !== detail.typed) {
							unexpected.push(`${label} / typed, detail: ${typed.detail}`);
						}
						for (const path of ["launch", "deferred"] as const) {
							const launched = await decide(prewalkCase, path);
							check(label, path, launched.outcome, typed.outcome, prewalkCase.expected);
							if (detail) {
								const sameAsTyped = detail.launch === undefined;
								check(
									label,
									`${path}, detail`,
									launched.detail,
									sameAsTyped ? typed.detail : undefined,
									detail.launch ?? detail.typed,
								);
							}
							if (path === "launch" && prewalkCase.extension) {
								check(
									label,
									"launch, main.ts deferred it",
									launched.deferredByMain ? "deferred" : "resolved at once",
									undefined,
									"deferred",
								);
							}
							if (returnsTo) {
								check(
									label,
									`${path}, after credentials`,
									launched.returned ?? "none",
									typed.returned ?? "none",
									returnsTo,
								);
							}
						}
						if (prewalkCase.aliasPaths) {
							const [typedModel = "none"] = typed.outcome.split(", ");
							const [expectedModel = "none"] = prewalkCase.expected.split(", ");
							check(label, "--model", await servedAtLaunch(prewalkCase), typedModel, expectedModel);
							check(label, "gateway", await gatewayServes(prewalkCase), typedModel, expectedModel);
						}
						if (prewalkCase.failover) {
							const { failing, requests } = prewalkCase.failover;
							for (const { status, error } of runtimeFailures) {
								const walked = await servedAtLaunch(prewalkCase, { failing, error });
								check(label, `--model, after ${status}`, walked, undefined, requests.join(" → "));
							}
						}
					}
					console.log(
						["| Shape | Target | Path | Outcome | Typed /prewalk |", "|---|---|---|---|---|", ...rows].join("\n"),
					);
					expect({ disagreements, unexpected }).toEqual({ disagreements: [], unexpected: [] });
				};

				// Every role shape the reviews have used, each through every path that serves it: the launch prewalk (at
				// once and deferred), a typed `/prewalk`, and, for a role alias, `--model <role>`'s first request and the
				// stdio gateway's first candidate with credentials. A list target is read entry by entry, in the order a
				// role with the same value is. Bare spellings (`default`, `review`) do not go through `--model` and the
				// gateway: there a model whose id is the bare word comes first, the order `--model` documents (with cursor
				// keyed, `--model default` starts on `cursor/default`).
				test("every target shape the reviews have used gives its expected outcome on every path", async () => {
					const keyedOpenai = "openai/gpt-4o";
					/** A model only `providerExtension` registers. */
					const runtimeModel = "runtime-provider/runtime-model";
					/** The `default` chain's entry in the failover rows of settings A and B. */
					const defaultChainEntry = "anthropic/claude-sonnet-4-5";
					const row = (
						fields: Pick<PrewalkCase, "name" | "target" | "expected"> & Partial<PrewalkCase>,
					): PrewalkCase => ({ roles: {}, chains: {}, disabledProviders: [], keys: [], ...fields });
					const capturedList = "anthropic/claude-sonnet-4-5,anthropic/review-original-absent-42";
					await expectSameOnEveryPath([
						...shapes.flatMap(shape =>
							spellings.map(spelling =>
								row({
									name: shape.name,
									target: spelling.target,
									roles: { [spelling.role]: shape.value },
									chains: { [spelling.role]: [chainEntry] },
									disabledProviders: shape.disabledProviders,
									keys: shape.keys,
									expected:
										shape.expected === "chain served"
											? `${chainEntry}, chain served`
											: "none, provider disabled",
									aliasPaths: spelling.target.startsWith("@"),
								}),
							),
						),
						row({
							name: "list: both keyed",
							target: `${keyedOpenai},${chainEntry}`,
							expected: `${keyedOpenai}, none`,
						}),
						row({
							name: "list: disabled keyed, then keyed",
							target: `${keyed},${keyedOpenai}`,
							disabledProviders: ["anthropic"],
							keys: ["anthropic"],
							expected: `${keyedOpenai}, none`,
						}),
						row({
							name: "list: keyless, then keyed",
							target: `${keyless},${keyedOpenai}`,
							expected: `${keyedOpenai}, none`,
						}),
						row({
							name: "list: keyless with a chain, then keyed",
							target: `${keyless},${keyedOpenai}`,
							chains: { [keyless]: [chainEntry] },
							expected: `${keyedOpenai}, none`,
						}),
						row({
							name: "list: refused copy with a chain, then keyless",
							target: `${flat.id},${keyless}`,
							chains: { [flat.id]: [chainEntry] },
							expected: `${chainEntry}, chain served`,
						}),
						row({
							name: "list: nothing serves",
							target: `${keyless},openai/absent-model-xyz-42`,
							expected: "none, no API key",
						}),
						row({
							name: "nested: review names @default, a keyed model",
							target: "@review",
							roles: { review: "@default", default: keyedOpenai },
							expected: `${keyedOpenai}, none`,
							aliasPaths: true,
						}),
						row({
							name: "nested: review names @default, a model without credentials",
							target: "@review",
							roles: { review: "@default", default: keyless },
							chains: { review: [chainEntry] },
							expected: `${chainEntry}, chain served`,
							aliasPaths: true,
						}),
						row({
							name: "inherited: smol unset, default a keyed model",
							target: "@smol",
							roles: { default: keyedOpenai },
							expected: `${keyedOpenai}, none`,
							aliasPaths: true,
						}),
						row({
							name: "inherited: smol unset, default a model without credentials",
							target: "@smol",
							roles: { default: keyless },
							chains: { smol: [chainEntry] },
							expected: `${chainEntry}, chain served`,
							aliasPaths: true,
						}),
						...["@default", "default"].map(target =>
							row({
								name: "a captured role list whose first model gains credentials later",
								target,
								roles: { default: capturedList },
								chains: { default: [chainEntry] },
								expected: `${chainEntry}, chain served`,
								aliasPaths: target === "@default",
								returnsTo: { provider: "anthropic", model: "anthropic/claude-sonnet-4-5" },
							}),
						),
						// A runtime failure (429, 503) of a role's model that has credentials: the role's own chain, then the
						// model's, as a literal `provider/id` role walks them (the last row, the control), also where the role
						// names the model by an alias, by a bare id, or by inheritance.
						...(
							[
								[
									"failover: review names @default, a keyed model",
									"@review",
									{ review: "@default", default: keyedOpenai },
								],
								["failover: review names a keyed model by bare id", "@review", { review: "gpt-4o" }],
								["failover: smol unset, default a keyed model", "@smol", { default: keyedOpenai }],
								[
									"failover: review names a keyed model as provider/id (control)",
									"@review",
									{ review: keyedOpenai },
								],
							] as const
						).map(([name, target, roles]) =>
							row({
								name,
								target,
								roles: { ...roles },
								chains: { [target.slice(1)]: [keyed], [keyedOpenai]: [chainEntry] },
								keys: ["anthropic"],
								expected: `${keyedOpenai}, none`,
								aliasPaths: true,
								failover: { failing: [keyedOpenai, keyed], requests: [keyedOpenai, keyed, chainEntry] },
							}),
						),
						// The session role's own `retry.fallbackChains` key governs, however `modelRoles` spells the role: with
						// no key of its own the role takes the `default` chain (setting A), and its own empty list stops the
						// walk (setting B), for the literal `provider/id` role (the control) and for the alias, bare-id and
						// inherited ones alike. `default` is openai/gpt-4o with the chain [anthropic/claude-sonnet-4-5], and
						// openai/gpt-4o has no chain of its own.
						...(["A: no key of its own", "B: its own key, empty"] as const).flatMap(setting =>
							(
								[
									["literal (control)", "@review", { review: keyedOpenai, default: keyedOpenai }],
									["alias", "@review", { review: "@default", default: keyedOpenai }],
									["bare id", "@review", { review: "gpt-4o", default: keyedOpenai }],
									["inherited", "@smol", { default: keyedOpenai }],
								] as const
							).map(([spelling, target, roles]) =>
								row({
									name: `failover, ${setting}: ${spelling}`,
									target,
									roles: { ...roles },
									chains: {
										default: [defaultChainEntry],
										...(setting.startsWith("B") ? { [target.slice(1)]: [] } : {}),
									},
									keys: ["anthropic"],
									expected: `${keyedOpenai}, none`,
									aliasPaths: true,
									failover: {
										failing: [keyedOpenai],
										requests: setting.startsWith("A")
											? [keyedOpenai, defaultChainEntry]
											: [keyedOpenai, keyedOpenai],
									},
								}),
							),
						),
						// Several keyed providers serve the bare id the role names (openai, azure, github-copilot), and the
						// provider order puts azure first: the session role is the model startup started, azure/gpt-4o, so a
						// runtime failure of it walks the `default` chain, not another provider's gpt-4o first.
						row({
							name: "failover: review names a bare id several keyed providers serve",
							target: "@review",
							roles: { review: "gpt-4o" },
							chains: { default: [defaultChainEntry] },
							keys: ["anthropic", "azure", "github-copilot"],
							settings: { modelProviderOrder: ["azure", "openai", "github-copilot"] },
							expected: "azure/gpt-4o, none",
							aliasPaths: true,
							failover: { failing: ["azure/gpt-4o"], requests: ["azure/gpt-4o", defaultChainEntry] },
						}),
						// A target an extension's provider serves, through the real launch: main.ts defers it until extensions
						// load and resolves it with its own `deferredPrewalk` (the deferred column builds that by hand). With
						// `--model openai/gpt-4` rewriting `default`, a bare `default` and a role naming `@default` must still
						// read `default` as the launch read it.
						row({
							name: "extension: review names the extension's model",
							target: "@review",
							roles: { review: runtimeModel },
							expected: `${runtimeModel}, none`,
							extension: true,
						}),
						row({
							name: "extension: default names the extension's model",
							target: "default",
							roles: { default: runtimeModel },
							expected: `${runtimeModel}, none`,
							extension: true,
						}),
						row({
							name: "extension: review names @default, the extension's model",
							target: "@review",
							roles: { review: "@default", default: runtimeModel },
							expected: `${runtimeModel}, none`,
							extension: true,
						}),
						row({
							name: "extension: list, the extension's model, then keyed",
							target: `${runtimeModel},${keyedOpenai}`,
							expected: `${runtimeModel}, none`,
							extension: true,
						}),
						// A role alias with a thinking suffix arms its chain's entry at that level, and the session asks again
						// for the alias as given, suffix included; also where the role names `@default`, which `--model`
						// rewrote.
						row({
							name: "suffix: review a model without credentials",
							target: "@review:high",
							roles: { review: keyless },
							chains: { review: [chainEntry] },
							expected: `${chainEntry}, chain served`,
							detail: { typed: "high, asks again for @review:high" },
						}),
						row({
							name: "suffix: review names @default, a model without credentials",
							target: "@review:high",
							roles: { review: "@default", default: keyless },
							chains: { review: [chainEntry] },
							expected: `${chainEntry}, chain served`,
							// A launch asks again for the role's patterns as it read them: the settings `--model` rewrote now
							// expand `@review:high` to `openai/gpt-4:high`. `/prewalk` at a session whose settings nothing
							// rewrote asks again for the alias, which expands to the same patterns there.
							detail: {
								typed: "high, asks again for @review:high",
								launch: `high, asks again for ${keyless}:high`,
							},
						}),
						// A list that holds a role name reads that entry as the role, as the launch read it: its model when it
						// has credentials, else the next entry with credentials, before any chain.
						row({
							name: "list: a role name whose model is keyed, then keyed",
							target: `default,${keyedOpenai}`,
							roles: { default: keyed },
							keys: ["anthropic"],
							expected: `${keyed}, none`,
						}),
						row({
							name: "list: a role name whose model has no credentials, then keyed",
							target: `default,${keyedOpenai}`,
							roles: { default: keyless },
							chains: { default: [chainEntry] },
							expected: `${keyedOpenai}, none`,
						}),
						// With cursor keyed, `cursor/default` is a model with credentials whose id is the bare word `default`:
						// the list's `default` entry is still the role, so its model without credentials yields to the next
						// entry, not to `cursor/default`.
						row({
							name: "list: a role name whose model has no credentials, then keyed, a model with that id keyed",
							target: `default,${keyedOpenai}`,
							roles: { default: keyless },
							chains: { default: [chainEntry] },
							keys: ["cursor"],
							expected: `${keyedOpenai}, none`,
						}),
						// A captured list for a role other than `default`.
						...["@review", "review"].map(target =>
							row({
								name: "a captured review list whose first model gains credentials later",
								target,
								roles: { review: capturedList },
								chains: { review: [chainEntry] },
								expected: `${chainEntry}, chain served`,
								aliasPaths: target === "@review",
								returnsTo: { provider: "anthropic", model: "anthropic/claude-sonnet-4-5" },
							}),
						),
					]);
				}, 1_800_000);
			});

			/**
			 * A session started on `model` through `createAgentSession({ model })`, recorded under `modelRole` where given,
			 * else under the implicit `default`; with `launch`, started instead by the real `--model <launch>` launch
			 * (main.ts), with `providerExtension` loaded where `extension` is set. Only `keys` have credentials. `model`
			 * answers `status` (503 unless given) and every other model answers: the role the session records, every
			 * request of one prompt, and the first line of the prompt's error where it fails.
			 */
			const walkAfterFailure = (setup: {
				keys: string[];
				roles: Record<string, string>;
				chains: Record<string, string[]>;
				model: string;
				modelRole?: string;
				launch?: string;
				extension?: boolean;
				status?: 429 | 503;
			}) =>
				withoutAmbientCredentials(async () => {
					const authStorage = createInMemoryAuthStorage();
					authStoragesToClose.push(authStorage);
					const modelRegistry = registryWith(authStorage, { keyOpenai: false });
					for (const provider of setup.keys) authStorage.keys.setRuntime(provider, `${provider}-key`);
					const settings = Settings.isolated({
						modelRoles: setup.roles,
						"retry.fallbackChains": setup.chains,
						"retry.enabled": true,
						"retry.baseDelayMs": 1,
						"retry.maxRetries": 1,
					});
					const sessionManager = SessionManager.inMemory(tempDir);
					const slash = setup.model.indexOf("/");
					const start = setup.launch
						? await buildCliSessionOptions(
								parseArgs(["--model", setup.launch]),
								[],
								sessionManager,
								modelRegistry,
								settings,
							)
						: {
								model: modelRegistry.find(setup.model.slice(0, slash), setup.model.slice(slash + 1)),
								modelRole: setup.modelRole,
							};
					const { session } = await createAgentSession({
						...start,
						cwd: tempDir,
						agentDir: tempDir,
						authStorage,
						modelRegistry,
						settings,
						sessionManager,
						disableExtensionDiscovery: true,
						extensions: setup.extension ? [providerExtension] : [],
						skills: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						enableMCP: false,
						enableLsp: false,
						skipPythonPreflight: true,
						rules: [],
						preloadedCustomToolPaths: [],
						toolNames: ["read"],
					});
					try {
						if (!schedulerClockMocked) {
							mockSchedulerWaitWithClock();
							schedulerClockMocked = true;
						}
						const requests: string[] = [];
						const mock = createMockModel();
						session.agent.streamFn = (model, context, streamOptions) => {
							const requested = `${model.provider}/${model.id}`;
							requests.push(requested);
							mock.push(
								requested !== setup.model
									? { content: ["ok"] }
									: setup.status === 429
										? { throw: "429 rate_limit_error: rate limit exceeded" }
										: { throw: "overloaded_error: provider returned error 503" },
							);
							return mock.stream(model, context, streamOptions);
						};
						let error: string | undefined;
						try {
							await session.prompt("hi");
							await session.waitForIdle();
						} catch (thrown) {
							error = (thrown instanceof Error ? thrown.message : String(thrown)).split("\n")[0];
						}
						return {
							role: session.sessionManager.getLastModelChangeRole({ skipEphemeral: true }),
							requests,
							...(error === undefined ? {} : { error }),
						};
					} finally {
						await session.dispose();
					}
				});
			const sonnet = "anthropic/claude-sonnet-4-5";
			const gemini = "google/gemini-2.5-flash";
			const everyProvider = ["openai", "anthropic", "google", "github-copilot", "azure"];

			// A model chosen apart from the session's role (`createAgentSession({ model })`, recorded under the implicit
			// `default`) is read as `default`'s only where `default` resolves to that model as startup resolves it. Else
			// `default` stays as written, as at 43257e45, and the walk takes the chain the current model's own role keys.
			describe("a model chosen apart from its role", () => {
				// `default` names another model by an alias: the `default` chain is read from the current model, and its
				// later entries stay after it. cb49372f read the alias as the model it names (openai/gpt-4o), found the
				// current model at the chain's end, and lost openai/gpt-4-turbo.
				test("keeps the default chain's entries where default names another model by an alias", async () => {
					expect(
						await walkAfterFailure({
							keys: ["openai", "anthropic"],
							roles: { default: "@seed", seed: "openai/gpt-4o" },
							chains: { default: ["openai/gpt-4-turbo", sonnet] },
							model: sonnet,
						}),
					).toEqual({ role: "default", requests: [sonnet, "openai/gpt-4-turbo"] });
				});

				// `default` matches the chosen model only loosely: a bare id that another keyed provider serves first
				// (`gpt-4o` resolves to openai/gpt-4o, the session runs github-copilot/gpt-4o), or a substring (`gpt-4`
				// resolves to openai/gpt-4, the session runs openai/gpt-4o). `default` did not supply the model, so the
				// role naming it literally (`alt`) keys the walk, as at 43257e45. dbdf70ba read `default` as the chosen
				// model (one candidate, `parseModelPattern`), and its role hint took the `default` chain instead.
				test.each([
					{
						name: "a bare id another provider serves first",
						model: "github-copilot/gpt-4o",
						roles: { default: "gpt-4o", alt: "github-copilot/gpt-4o" },
					},
					{
						name: "a substring of the chosen id",
						model: "openai/gpt-4o",
						roles: { default: "gpt-4", alt: "openai/gpt-4o" },
					},
				])("keeps the walk of the role naming the model where default is $name", async ({ model, roles }) => {
					expect(
						await walkAfterFailure({
							keys: everyProvider,
							roles,
							chains: { default: [sonnet], alt: [gemini] },
							model,
						}),
					).toEqual({ role: "default", requests: [model, gemini] });
				});
			});

			// A role whose value is a list reads as the model it supplied, whatever the list's first entry: a first entry
			// that names a provider (`openai/gpt-4.1`) is not the whole role. The literal role (`review = <that model>`) is
			// the control, and the list must walk as it does. dbdf70ba parsed `openai/gpt-4.1,claude-sonnet-4-5` as one
			// model, `openai` with the id `gpt-4.1,claude-sonnet-4-5`, put it first in the role's chain, found the
			// session's Sonnet at the chain's end, and skipped Gemini.
			describe("a role list whose first entry names a provider", () => {
				test.each([
					{ name: "the literal role (control)", review: sonnet },
					{ name: "a list whose first entry has no credentials", review: "openai/gpt-4.1,claude-sonnet-4-5" },
				])("walks the role's chain from the model it supplied: $name", async ({ review }) => {
					expect(
						await walkAfterFailure({
							keys: ["anthropic", "google"],
							roles: { default: sonnet, review },
							chains: { review: [gemini, sonnet] },
							model: sonnet,
							modelRole: "review",
						}),
					).toEqual({ role: "review", requests: [sonnet, gemini] });
				});

				// The same through `--model @review`, where the list's first entry has credentials and starts the session,
				// and for one model with a stray trailing comma (`anthropic/claude-sonnet-4-5,`), which startup reads as that
				// model: the role's own chain, and with no key of its own the `default` chain under its name. 70784305 still
				// returned the raw value for the comma, read as the id `claude-sonnet-4-5,`, and asked Sonnet again.
				const ownChain: Record<string, string[]> = { review: [gemini, sonnet] };
				const defaultChain: Record<string, string[]> = { default: ["openai/gpt-4-turbo", sonnet] };
				test.each([
					{ name: "the literal role (control)", review: sonnet, chains: ownChain, next: gemini },
					{
						name: "a list whose first entry starts the session",
						review: `${sonnet},gpt-4o`,
						chains: ownChain,
						next: gemini,
					},
					{ name: "one model and a trailing comma", review: `${sonnet},`, chains: ownChain, next: gemini },
					{
						name: "the literal role with no key of its own (control)",
						review: sonnet,
						chains: defaultChain,
						next: "openai/gpt-4-turbo",
					},
					{
						name: "one model and a trailing comma, with no key of its own",
						review: `${sonnet},`,
						chains: defaultChain,
						next: "openai/gpt-4-turbo",
					},
				])("walks the role's chain at launch: $name", async ({ review, chains, next }) => {
					expect(
						await walkAfterFailure({
							keys: ["openai", "anthropic", "google"],
							roles: { default: "openai/gpt-4o", review },
							chains,
							model: sonnet,
							launch: "@review",
						}),
					).toEqual({ role: "review", requests: [sonnet, next] });
				});
			});

			// `--model @review` that main.ts leaves to createAgentSession keeps the role `review`, as a role resolved at
			// once does: its own `retry.fallbackChains` key governs, `[]` stopping there, and without a key of its own it
			// takes the `default` chain. 8cf606f8333 recorded the role only where main.ts resolved it at once, so these
			// sessions recorded `default` (or the session's list, `session:list`) and walked another chain. main.ts defers
			// the role where a later pattern of it matched (`missing-model,gpt-4o:high`: Sol's case), and where no
			// pattern of it names a model at launch (an extension's model, models the catalog lacks, another
			// provider's copy without credentials), each served by its chain.
			describe("a role alias whose selection main.ts defers keeps the role", () => {
				const sol = { default: "openai/gpt-4o", review: "@choices", choices: "missing-model,gpt-4o:high" };
				const literal = { default: "openai/gpt-4o", review: "openai/gpt-4o" };
				const gpt4o = "openai/gpt-4o";
				const runtime = "runtime-provider/runtime-model";
				const ownEmpty: Record<string, string[]> = { default: [sonnet], review: [] };
				const ownSonnet: Record<string, string[]> = { default: [gemini], review: [sonnet] };
				const defaultOnly: Record<string, string[]> = { default: [gemini] };
				/** A launch of `--model @review`: what fails (`model`, gpt-4o unless given) and the requests it must make. */
				interface DeferredRoleRow {
					name: string;
					roles: Record<string, string>;
					chains: Record<string, string[]>;
					model?: string;
					extension?: boolean;
					status?: 429 | 503;
					requests: string[];
				}
				const rows: DeferredRoleRow[] = [
					{ name: "Sol's case, 429", roles: sol, chains: ownEmpty, status: 429, requests: [gpt4o, gpt4o] },
					{ name: "Sol's case, 503", roles: sol, chains: ownEmpty, status: 503, requests: [gpt4o, gpt4o] },
					{ name: "Sol's role, its own chain", roles: sol, chains: ownSonnet, requests: [gpt4o, sonnet] },
					{ name: "Sol's role, no key of its own", roles: sol, chains: defaultOnly, requests: [gpt4o, gemini] },
					// The role's list names a model after the one that matched: the role's chain decides, not the list.
					{
						name: "a list with a model after the match",
						roles: { ...sol, choices: "missing-model,gpt-4o:high,openai/gpt-4-turbo" },
						chains: ownEmpty,
						requests: [gpt4o, gpt4o],
					},
					// Controls: the role resolved at once, which recorded the role before.
					{ name: "at once (control)", roles: literal, chains: ownEmpty, requests: [gpt4o, gpt4o] },
					{
						name: "at once, its own chain (control)",
						roles: literal,
						chains: ownSonnet,
						requests: [gpt4o, sonnet],
					},
					{
						name: "at once, no key of its own (control)",
						roles: literal,
						chains: defaultOnly,
						requests: [gpt4o, gemini],
					},
					// No pattern of the role names a model at launch.
					{
						name: "a role naming an extension's model through another role",
						roles: { default: gpt4o, review: "@rt", rt: runtime },
						chains: { default: [gemini], review: [] },
						model: runtime,
						extension: true,
						requests: [runtime, runtime],
					},
					{
						name: "a role whose model the catalog lacks, served by its chain",
						roles: { default: sonnet, review: "missing-model-x" },
						chains: { default: [gemini], review: [gpt4o] },
						requests: [gpt4o, gpt4o],
					},
					{
						name: "a role whose model is another provider's copy without credentials, served by its chain",
						roles: { default: gpt4o, review: `openai/${bare}` },
						chains: { default: [gemini], review: [sonnet] },
						model: sonnet,
						requests: [sonnet, sonnet],
					},
				];
				test.each(rows)(
					"walks the role's chain: $name",
					async ({ roles, chains, status, model, extension, requests }) => {
						expect(
							await walkAfterFailure({
								keys: ["openai", "anthropic", "google"],
								roles,
								chains,
								model: model ?? gpt4o,
								launch: "@review",
								extension,
								status,
							}),
						).toEqual({ role: "review", requests });
					},
				);
			});

			// A deferred `--model @review` walks as the same role resolved at once, also where the role's only model has no
			// key: the session's `default` is the role's model either way (main.ts rewrites it at once, and through
			// `onModelRoleSelected` where it defers), so a role without a chain key of its own reads the `default` chain from
			// that model. Without the rewrite, the deferred walk read that chain from the configured `default` role's model.
			// openai has no key, so the session's model, openai/gpt-4o, makes no request; Sonnet answers 503.
			describe("a deferred role whose model has no key walks as the role resolved at once", () => {
				// Each setting twice: the role resolved at once (`review = gpt-4o`, the control), and the deferred launch,
				// whose first pattern names no model.
				const settings = [
					{
						name: "default chain [gemini], default gemini",
						def: gemini,
						chains: { default: [gemini] },
						requests: [gemini],
					},
					{
						name: "default chain [gemini], default Sonnet",
						def: sonnet,
						chains: { default: [gemini] },
						requests: [gemini],
					},
					{
						name: "default chain [gpt-4-turbo, Sonnet], default gemini",
						def: gemini,
						chains: { default: ["openai/gpt-4-turbo", sonnet] },
						requests: [sonnet, sonnet],
					},
				];
				test.each(
					settings.flatMap(setting => [
						{ ...setting, launch: "at once (control)", review: { review: "gpt-4o" } },
						{ ...setting, launch: "deferred", review: { review: "@choices", choices: "missing-model,gpt-4o" } },
					]),
				)("$name, $launch", async ({ def, chains, requests, review }) => {
					expect(
						await walkAfterFailure({
							keys: ["anthropic", "google"],
							roles: { default: def, ...review },
							chains,
							model: sonnet,
							launch: "@review",
						}),
					).toEqual({ role: "review", requests });
				});
			});

			// A role whose only model has no key still owns that model, so its own `retry.fallbackChains` key replaces
			// `default`'s, at once and deferred (a model-selector or `provider/*` key for that model still applies after
			// it, rows below): `[]` stops with the missing key, and `[Sonnet]` serves Sonnet. The walk read the
			// role's model only among models with credentials (f4e81df6926), so it never matched the session's model and
			// the `default` chain followed the role's: since fd83e877612 a model without a key walks a chain, and since
			// 8cf606f8333 the launch records the role. openai has no key; `default` is Sonnet, which answers 503.
			describe("a role whose only model has no key walks its own chain", () => {
				const atOnce: Record<string, string> = { review: "gpt-4o" };
				const deferred: Record<string, string> = { review: "@choices", choices: "missing-model,gpt-4o" };
				const rows: { launch: string; chain: string[]; review: Record<string, string> }[] = [
					{ launch: "at once", chain: [], review: atOnce },
					{ launch: "deferred", chain: [], review: deferred },
					{ launch: "at once", chain: [sonnet], review: atOnce },
					{ launch: "deferred", chain: [sonnet], review: deferred },
				];
				test.each(rows)("$launch, review chain $chain", async ({ chain, review }) => {
					expect(
						await walkAfterFailure({
							keys: ["anthropic", "google"],
							roles: { default: sonnet, ...review },
							chains: { review: chain, default: [gemini] },
							model: sonnet,
							launch: "@review",
						}),
					).toEqual(
						chain.length === 0
							? { role: "review", requests: [], error: "No API key found for openai." }
							: { role: "review", requests: [sonnet, gemini] },
					);
				});

				// The role owns its keyless model, so its own key replaces `default`'s; it does not override a key the user
				// wrote for that model. A model-selector (`openai/gpt-4o`) or provider-wildcard (`openai/*`) chain for the
				// role's model still applies beside `review: []`, as it did before, so the missing-key walk asks Gemini.
				const modelKeys: { launch: string; key: string; review: Record<string, string> }[] = [
					{ launch: "at once", key: "openai/gpt-4o", review: atOnce },
					{ launch: "deferred", key: "openai/gpt-4o", review: deferred },
					{ launch: "at once", key: "openai/*", review: atOnce },
					{ launch: "deferred", key: "openai/*", review: deferred },
				];
				test.each(modelKeys)("$launch, review chain [], and $key: [gemini]", async ({ key, review }) => {
					expect(
						await walkAfterFailure({
							keys: ["anthropic", "google"],
							roles: { default: sonnet, ...review },
							chains: { review: [], default: [gemini], [key]: [gemini] },
							model: sonnet,
							launch: "@review",
						}),
					).toEqual({ role: "review", requests: [gemini] });
				});
			});

			// A deferred role selected through the SDK (`createAgentSession({ modelPattern: "@review", modelRole })`)
			// leaves its caller's `settings` as they were, as its resolved-at-once twin (`{ model, modelRole }`) does, so
			// another session on the same settings keeps its `default` chain. A selection that wrote its model into the
			// caller's `default` would change it for every session on those settings, and disposing the session would
			// leave it there. Only the CLI makes a role's model `default`, in the settings main.ts owns.
			test("a deferred SDK role leaves its caller's settings and their other sessions alone", () =>
				withoutAmbientCredentials(async () => {
					const authStorage = createInMemoryAuthStorage();
					authStoragesToClose.push(authStorage);
					const modelRegistry = registryWith(authStorage, { keyOpenai: true });
					for (const provider of ["anthropic", "google"]) authStorage.keys.setRuntime(provider, `${provider}-key`);
					const settings = Settings.isolated({
						modelRoles: { default: sonnet, review: "@choices", choices: "missing-model,gpt-4o" },
						"retry.fallbackChains": { review: [], default: [gemini] },
						"retry.enabled": true,
						"retry.baseDelayMs": 1,
						"retry.maxRetries": 1,
					});
					const common = {
						cwd: tempDir,
						agentDir: tempDir,
						authStorage,
						modelRegistry,
						settings,
						disableExtensionDiscovery: true,
						extensions: [],
						skills: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						enableMCP: false,
						enableLsp: false,
						skipPythonPreflight: true,
						rules: [],
						preloadedCustomToolPaths: [],
						toolNames: ["read"],
					};
					const { session: first } = await createAgentSession({
						...common,
						model: modelRegistry.find("anthropic", "claude-sonnet-4-5"),
						sessionManager: SessionManager.inMemory(tempDir),
					});
					try {
						const before = settings.getModelRole("default");
						const { session: second } = await createAgentSession({
							...common,
							modelPattern: "@review",
							modelRole: "review",
							sessionManager: SessionManager.inMemory(tempDir),
						});
						const whileSecondRuns = settings.getModelRole("default");
						const secondModel = `${second.model?.provider}/${second.model?.id}`;
						await second.dispose();
						if (!schedulerClockMocked) {
							mockSchedulerWaitWithClock();
							schedulerClockMocked = true;
						}
						const requests: string[] = [];
						const mock = createMockModel();
						first.agent.streamFn = (model, context, streamOptions) => {
							const requested = `${model.provider}/${model.id}`;
							requests.push(requested);
							mock.push(
								requested === sonnet
									? { throw: "overloaded_error: provider returned error 503" }
									: { content: ["ok"] },
							);
							return mock.stream(model, context, streamOptions);
						};
						await first.prompt("hi");
						await first.waitForIdle();
						expect({
							before,
							whileSecondRuns,
							secondModel,
							afterDispose: settings.getModelRole("default"),
							firstSession: requests,
						}).toEqual({
							before: sonnet,
							whileSecondRuns: sonnet,
							secondModel: "openai/gpt-4o",
							afterDispose: sonnet,
							firstSession: [sonnet, gemini],
						});
					} finally {
						await first.dispose();
					}
				}));

			// A deferred role takes the first of its models, in the role's order, that has credentials once extensions
			// have loaded, as startup resolves a role (`resolveCliModel`); only where none has, the first that names a
			// model. main.ts defers `gpt-4o,claude-sonnet-4-5` because its keyed match comes second, so that a model an
			// extension registers late can still come first, not to start on a model that cannot run. The deferred
			// selection took the keyless gpt-4o; with `review: []` its walk then asked Gemini or failed the first prompt.
			// anthropic and google keyed, `default = gemini`; Sonnet answers 503. The role resolved at once, with Sonnet
			// first, is the control.
			describe("a deferred role takes its first model with credentials", () => {
				const rows: { name: string; review: string; chains: Record<string, string[]>; requests: string[] }[] = [];
				const settings: [string, Record<string, string[]>, string[]][] = [
					["review: []", { review: [], default: [gemini] }, [sonnet, sonnet]],
					["review: [Sonnet]", { review: [sonnet], default: [gemini] }, [sonnet, sonnet]],
					["no key of its own", { default: [gemini] }, [sonnet, gemini]],
				];
				for (const [chainName, chains, requests] of settings) {
					rows.push(
						{
							name: `at once, Sonnet first (control), ${chainName}`,
							review: `${sonnet},gpt-4o`,
							chains,
							requests,
						},
						{
							name: `deferred, gpt-4o first, ${chainName}`,
							review: "gpt-4o,claude-sonnet-4-5",
							chains,
							requests,
						},
					);
				}
				test.each(rows)("$name", async ({ review, chains, requests }) => {
					expect(
						await walkAfterFailure({
							keys: ["anthropic", "google"],
							roles: { default: gemini, review },
							chains,
							model: sonnet,
							launch: "@review",
						}),
					).toEqual({ role: "review", requests });
				});

				// The reason main.ts defers: a first model an extension registers, with credentials, still wins.
				test("a first model an extension registers late still wins", async () => {
					const runtime = "runtime-provider/runtime-model";
					expect(
						await walkAfterFailure({
							keys: ["anthropic", "google"],
							roles: { default: gemini, review: `${runtime},claude-sonnet-4-5` },
							chains: { review: [], default: [gemini] },
							model: runtime,
							launch: "@review",
							extension: true,
						}),
					).toEqual({ role: "review", requests: [runtime, runtime] });
				});
			});

			// `--model <role>` at launch (main.ts) and `omp auth-gateway stdio` (`selectorCandidates`) read a role through
			// `resolveCliModel`, as the prewalk paths above do: a role that lists a refused copy beside a keyed model on a
			// disabled provider, in either order, serves its chain, and only a role whose every match is on a disabled
			// provider stops with "provider disabled". `openai` and `anthropic` are keyed, anthropic is disabled, and the
			// role's chain names openai/gpt-4-turbo.
			describe("a role beside a disabled provider, at launch and in the stdio gateway", () => {
				const chainEntry = "openai/gpt-4-turbo";
				const keyed = "anthropic/claude-fable-5";
				const shapes = [
					{ name: "keyed model on a disabled provider", value: keyed, servesChain: false },
					{ name: "refused copy, then disabled keyed", value: `${flat.id},${keyed}`, servesChain: true },
					{ name: "disabled keyed, then refused copy", value: `${keyed},${flat.id}`, servesChain: true },
				];
				/** `value` is the review role's value, or the roles as a whole; the chain is `chainKey`'s. */
				const setup = (value: string | Record<string, string>, chainKey = "review") => {
					const authStorage = createInMemoryAuthStorage();
					authStoragesToClose.push(authStorage);
					const modelRegistry = registryWith(authStorage, {});
					authStorage.keys.setRuntime("anthropic", "anthropic-key");
					const settings = Settings.isolated({
						modelRoles: typeof value === "string" ? { review: value } : value,
						"retry.fallbackChains": { [chainKey]: [chainEntry] },
						disabledProviders: ["anthropic"],
					});
					return { authStorage, modelRegistry, settings };
				};
				/**
				 * The model `--model <target>` starts on and whether it serves as a fallback (with `request`: the model its
				 * first request goes to), or the launch's exit codes and error output.
				 */
				const launch = (
					value: string | Record<string, string>,
					target: string,
					{ request = false, chainKey = "review" }: { request?: boolean; chainKey?: string } = {},
				) =>
					withoutAmbientCredentials(async () => {
						const { authStorage, modelRegistry, settings } = setup(value, chainKey);
						const exits: number[] = [];
						const errors: string[] = [];
						vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => {
							exits.push(code ?? 0);
							throw new Error(`launch exited with ${code}`);
						});
						vi.spyOn(process.stderr, "write").mockImplementation(((text: string | Uint8Array) => {
							errors.push(String(text));
							return true;
						}) as typeof process.stderr.write);
						try {
							const options = await buildCliSessionOptions(
								parseArgs(["--model", target]),
								[],
								SessionManager.inMemory(tempDir),
								modelRegistry,
								settings,
							);
							vi.restoreAllMocks();
							const { session } = await createAgentSession({
								...options,
								cwd: tempDir,
								agentDir: tempDir,
								authStorage,
								modelRegistry,
								settings,
								sessionManager: SessionManager.inMemory(tempDir),
								disableExtensionDiscovery: true,
								extensions: [],
								skills: [],
								contextFiles: [],
								promptTemplates: [],
								slashCommands: [],
								enableMCP: false,
								enableLsp: false,
								skipPythonPreflight: true,
								rules: [],
								preloadedCustomToolPaths: [],
								toolNames: ["read"],
							});
							try {
								if (request) {
									const requests: string[] = [];
									const mock = createMockModel();
									session.agent.streamFn = (model, context, streamOptions) => {
										requests.push(`${model.provider}/${model.id}`);
										mock.push({ content: ["ok"] });
										return mock.stream(model, context, streamOptions);
									};
									await session.prompt("hi");
									await session.waitForIdle();
									return { firstRequest: requests[0] };
								}
								return {
									started: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
									isFallback: session.servingModel?.isFallback,
								};
							} finally {
								await session.dispose();
							}
						} catch {
							return { exits, error: errors.join("") };
						} finally {
							vi.restoreAllMocks();
						}
					});

				for (const shape of shapes) {
					for (const target of ["@review", "review"]) {
						test(`\`--model ${target}\`, ${shape.name}: ${shape.servesChain ? "starts on the chain's entry" : "stops with provider disabled"}`, async () => {
							expect(await launch(shape.value, target)).toEqual(
								shape.servesChain
									? { started: chainEntry, isFallback: true }
									: { exits: [1], error: expect.stringContaining('Provider "anthropic" is disabled') },
							);
						});
					}
					test(`the stdio gateway's candidates for \`@review\`, ${shape.name}: ${shape.servesChain ? "the chain's entry" : "none"}`, () =>
						withoutAmbientCredentials(async () => {
							const { modelRegistry, settings } = setup(shape.value);
							const candidates = selectorCandidates("@review", settings, modelRegistry);
							expect(candidates.map(model => `${model.provider}/${model.id}`)).toEqual(
								shape.servesChain ? [chainEntry] : [],
							);
						}));
				}

				// A model on a provider the settings disable is no runtime route and no gateway candidate, as a typed
				// selector reads it (`resolveUnservedSelectorChain`). 9ae88b95 already sent `--model @review` for the first
				// role to anthropic/claude-fable-5 and listed that model among the gateway's candidates for both.
				const gemini = getBundledModels("google").find(model => model.id.startsWith("gemini-"));
				if (!gemini) throw new Error("Expected a bundled google gemini model");
				const keyless = `google/${gemini.id}`;
				for (const [name, value] of [
					["a model without credentials, then disabled keyed", `${keyless},${keyed}`],
					["disabled keyed, then a model without credentials", `${keyed},${keyless}`],
				] as const) {
					test(`\`--model @review\`, ${name}: the first request goes to the chain's entry, not the disabled provider`, async () => {
						expect(await launch(value, "@review", { request: true })).toEqual({ firstRequest: chainEntry });
					});
					test(`the stdio gateway's candidates for \`@review\`, ${name}: none on the disabled provider`, () =>
						withoutAmbientCredentials(async () => {
							const { modelRegistry, settings } = setup(value);
							const candidates = selectorCandidates("@review", settings, modelRegistry);
							expect(candidates.map(model => `${model.provider}/${model.id}`)).toEqual([keyless, chainEntry]);
						}));
				}

				// A `--model` role whose model has no credentials walks its own chain, as `@default` does, also where the
				// role's value names that model only through an alias, by inheritance, or by a bare id: there the role's
				// chain had no model to start from (`getRetryFallbackPrimarySelector`) and the request failed with
				// "No API key". 9ae88b95 already failed all three.
				for (const [name, roles, target, chainKey] of [
					[
						"review names a bare id whose only enabled copy has no key",
						{ review: "claude-fable-5-1" },
						"@review",
						"review",
					],
					[
						"review names @default, a model without credentials",
						{ review: "@default", default: keyless },
						"@review",
						"review",
					],
					["an unset smol inherits default, a model without credentials", { default: keyless }, "@smol", "smol"],
				] as const) {
					test(`\`--model ${target}\`, ${name}: the first request goes to the role's chain entry`, async () => {
						expect(await launch({ ...roles }, target, { request: true, chainKey })).toEqual({
							firstRequest: chainEntry,
						});
					});
				}
			});

			// A selector a person types at a live session reads the same chain: `/model`, `/switch` and a
			// prewalk target all resolve through `resolveTypedModelSelector`. `openai` is keyed and lists
			// nothing, as above, so only the unkeyed aggregator copy matches the selector; the chain's entry
			// is a keyed `anthropic` model, and the session starts on another one.
			describe("typed at a live session", () => {
				const claude = getBundledModels("anthropic").filter(model => model.id.startsWith("claude-"));
				const [startModel, chainModel] = claude;
				if (!startModel || !chainModel) throw new Error("Expected two bundled anthropic chat models");
				const chainEntry = `anthropic/${chainModel.id}`;
				const startSelector = `anthropic/${startModel.id}`;
				/**
				 * A session started on `startOn` (default `startSelector`), with `chain` configured for the refused
				 * selector. `openai` lists nothing unless `openaiListsOthers`: then it lists its other bundled models, but
				 * not the selector's id.
				 */
				const withSession = <T>(
					chain: string[],
					extraSettings: Record<string, unknown>,
					body: (context: { session: AgentSession; settings: Settings }) => Promise<T> | T,
					options: { openaiListsOthers?: boolean; startOn?: string } = {},
				) =>
					withoutAmbientCredentials(async () => {
						const authStorage = createInMemoryAuthStorage();
						authStoragesToClose.push(authStorage);
						const modelRegistry = registryWith(authStorage, {});
						authStorage.keys.setRuntime("anthropic", "anthropic-key");
						if (!options.openaiListsOthers) dropOpenai(modelRegistry);
						const settings = Settings.isolated({
							"retry.fallbackChains": { [flat.id]: chain },
							...extraSettings,
						});
						const sessionManager = SessionManager.inMemory();
						const { session } = await createAgentSession({
							cwd: tempDir,
							agentDir: tempDir,
							authStorage,
							modelRegistry,
							settings,
							sessionManager,
							disableExtensionDiscovery: true,
							extensions: [],
							skills: [],
							contextFiles: [],
							promptTemplates: [],
							slashCommands: [],
							enableMCP: false,
							enableLsp: false,
							skipPythonPreflight: true,
							rules: [],
							preloadedCustomToolPaths: [],
							toolNames: ["read"],
							modelPattern: options.startOn ?? startSelector,
						});
						try {
							return await body({ session, settings });
						} finally {
							await session.dispose();
							vi.restoreAllMocks();
						}
					});
				/** Runs `command` at that session, and reports the model, the armed prewalk target and the output. */
				const runTyped = (
					command: string,
					chain: string[],
					options: { openaiListsOthers?: boolean; settings?: Record<string, unknown> } = {},
				) =>
					withSession(
						chain,
						options.settings ?? {},
						async ({ session, settings }) => {
							const output: string[] = [];
							await executeAcpBuiltinSlashCommand(command, {
								session,
								sessionManager: session.sessionManager,
								settings,
								cwd: tempDir,
								output: (text: string) => {
									output.push(text);
								},
								refreshCommands: () => {},
								reloadPlugins: async () => {},
							});
							const prewalk = session.getPrewalkState()?.target;
							return {
								model: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
								prewalk: prewalk ? `${prewalk.provider}/${prewalk.id}` : undefined,
								output,
							};
						},
						options,
					);

				test("`/model` serves the chain and says the refused model was not started", async () => {
					const { model, output } = await runTyped(`/model ${flat.id}`, [chainEntry]);
					expect(model).toBe(chainEntry);
					expect(output[0]).toContain(`Model "${flat.id}" not started`);
					expect(output[0]).toContain("served by its retry.fallbackChains entry");
					expect(output[1]).toBe(`Model set to ${chainEntry}.`);
				});

				test("`/switch` serves the chain for the session only", async () => {
					const { model, output } = await runTyped(`/switch ${flat.id}`, [chainEntry]);
					expect(model).toBe(chainEntry);
					expect(output[0]).toContain(`Model "${flat.id}" not started`);
					expect(output[1]).toBe(`Session-only model: ${chainEntry}.`);
				});

				/** Runs `command`, then one prompt, and reports how the session marks and announces the model it serves. */
				const servedAfter = (command: string) =>
					withSession([chainEntry], {}, async ({ session, settings }) => {
						const applied: Array<{ from: string; to: string; role: string }> = [];
						session.subscribe(event => {
							if (event.type === "retry_fallback_applied") {
								applied.push({ from: event.from, to: event.to, role: event.role });
							}
						});
						await executeAcpBuiltinSlashCommand(command, {
							session,
							sessionManager: session.sessionManager,
							settings,
							cwd: tempDir,
							output: () => {},
							refreshCommands: () => {},
							reloadPlugins: async () => {},
						});
						const isFallback = session.servingModel?.isFallback;
						const requests = await promptModels(session);
						return { isFallback, requests, applied };
					});

				for (const verb of ["/model", "/switch"]) {
					test(`\`${verb}\` serves the chain's entry as the selector's fallback`, async () => {
						expect(await servedAfter(`${verb} ${flat.id}`)).toEqual({
							isFallback: true,
							requests: [chainEntry],
							applied: [{ from: flat.id, to: chainEntry, role: flat.id }],
						});
					});
				}

				test("`/model` to a model the catalog holds is no fallback", async () => {
					// The control: the same session, a selector that names its model outright.
					expect(await servedAfter(`/model ${chainEntry}`)).toEqual({
						isFallback: false,
						requests: [chainEntry],
						applied: [],
					});
				});

				// A failure of the entry serving the selector moves on to the selector's next usable entry, as when
				// startup served the chain: the chain belongs to the selector, not only to the entry serving it.
				describe("a failing first entry", () => {
					const secondModel = claude[2];
					if (!secondModel) throw new Error("Expected a third bundled anthropic chat model");
					const secondEntry = `anthropic/${secondModel.id}`;
					/** Runs `command`, then one prompt whose requests to `chainEntry` fail with `error`; reports the models asked. */
					const failoverAfter = (command: string, error: string) =>
						withSession(
							[chainEntry, secondEntry],
							{ "retry.enabled": true, "retry.baseDelayMs": 1, "retry.maxRetries": 1 },
							async ({ session, settings }) => {
								await executeAcpBuiltinSlashCommand(command, {
									session,
									sessionManager: session.sessionManager,
									settings,
									cwd: tempDir,
									output: () => {},
									refreshCommands: () => {},
									reloadPlugins: async () => {},
								});
								if (!schedulerClockMocked) {
									mockSchedulerWaitWithClock();
									schedulerClockMocked = true;
								}
								const requests: string[] = [];
								const mock = createMockModel();
								session.agent.streamFn = (model, context, streamOptions) => {
									const selector = `${model.provider}/${model.id}`;
									requests.push(selector);
									mock.push(selector === chainEntry ? { throw: error } : { content: ["ok"] });
									return mock.stream(model, context, streamOptions);
								};
								try {
									await session.prompt("Work");
									await session.waitForIdle();
								} catch {}
								return { requests, answered: session.messages.at(-1)?.role === "assistant" };
							},
						);

					for (const verb of ["/model", "/switch"]) {
						for (const [kind, error] of [
							["a usage limit", "429 usage_limit_reached"],
							["a 503", "overloaded_error: provider returned error 503"],
						]) {
							test(`\`${verb}\`: ${kind} on the served entry moves on to the selector's next entry`, async () => {
								const { requests } = await failoverAfter(`${verb} ${flat.id}`, error);
								expect(requests[0]).toBe(chainEntry);
								expect(requests).toContain(secondEntry);
								expect(requests.at(-1)).toBe(secondEntry);
							});
						}
					}

					test("a model named outright keeps its own chain only", async () => {
						// The control: `/model <entry>` is no selector's fallback, so the selector's chain does not follow it.
						const { requests } = await failoverAfter(
							`/model ${chainEntry}`,
							"overloaded_error: provider returned error 503",
						);
						expect(requests[0]).toBe(chainEntry);
						expect(requests).not.toContain(secondEntry);
					});
				});

				/**
				 * Runs `command`, then one prompt held open while the person selects `startSelector`; reports how the answer
				 * the held run gave is attributed, and the fallback events.
				 */
				const modelChangedMidRun = (command: string) =>
					withSession([chainEntry], {}, async ({ session, settings }) => {
						await executeAcpBuiltinSlashCommand(command, {
							session,
							sessionManager: session.sessionManager,
							settings,
							cwd: tempDir,
							output: () => {},
							refreshCommands: () => {},
							reloadPlugins: async () => {},
						});
						const events: string[] = [];
						session.subscribe(event => {
							if (event.type === "retry_fallback_applied" || event.type === "retry_fallback_succeeded") {
								events.push(event.type);
							}
						});
						const started = Promise.withResolvers<void>();
						const release = Promise.withResolvers<void>();
						const mock = createMockModel({
							handler: async () => {
								started.resolve();
								await release.promise;
								return { content: ["answered on the entry"] };
							},
						});
						session.agent.streamFn = mock.stream;
						const start = session.model;
						const pending = session.prompt("Work");
						try {
							await started.promise;
							await session.setModel(startModel);
						} finally {
							release.resolve();
						}
						await pending;
						await session.waitForIdle();
						return {
							servedOn: session.servingModel?.modelIdentity,
							isFallback: session.servingModel?.isFallback,
							start: start ? `${start.provider}/${start.id}` : undefined,
							events,
						};
					});

				test("a change of model while a selector's fallback answers keeps that answer the fallback's", async () => {
					const outcome = await modelChangedMidRun(`/model ${flat.id}`);
					expect(outcome).toEqual({
						servedOn: chainEntry,
						isFallback: true,
						start: chainEntry,
						events: ["retry_fallback_applied", "retry_fallback_succeeded"],
					});
				});

				test("a change of model while a named model answers leaves that answer no fallback's", async () => {
					// The control: the same held run on a model named outright.
					const outcome = await modelChangedMidRun(`/model ${chainEntry}`);
					expect(outcome).toEqual({ servedOn: chainEntry, isFallback: false, start: chainEntry, events: [] });
				});

				/** The model-facing fallback notices two prompts after `command` leave on the branch, `retry.fallbackNotice` on. */
				const fallbackNoticesAfter = (command: string) =>
					withSession([chainEntry], { "retry.fallbackNotice": true }, async ({ session, settings }) => {
						await executeAcpBuiltinSlashCommand(command, {
							session,
							sessionManager: session.sessionManager,
							settings,
							cwd: tempDir,
							output: () => {},
							refreshCommands: () => {},
							reloadPlugins: async () => {},
						});
						await promptModels(session, "first");
						await promptModels(session, "second");
						return session.sessionManager
							.getBranch()
							.filter(
								entry => entry.type === "custom_message" && entry.customType === MODEL_FALLBACK_NOTICE_TYPE,
							)
							.map(entry => (entry.type === "custom_message" ? entry.details : undefined));
					});

				test("with `retry.fallbackNotice` on, the model is told it answers for the selector", async () => {
					// `to` is the served selector with the session's thinking level (`<entry>:high`).
					expect(await fallbackNoticesAfter(`/model ${flat.id}`)).toEqual([
						{ from: flat.id, to: expect.stringMatching(new RegExp(`^${chainEntry}(:|$)`)) },
					]);
				});

				test("with `retry.fallbackNotice` on, a model named outright gets no fallback notice", async () => {
					// The control: `/model` to a model named outright is no move a fallback caused.
					expect(await fallbackNoticesAfter(`/model ${chainEntry}`)).toEqual([]);
				});

				/**
				 * `/model <command target>`, the prompts `before` (each answered, or failed with a 400), a resume of the
				 * transcript, `/model <afterResume>` where given, two more prompts, `retry.fallbackNotice` on: the
				 * model-facing notices on the branch, and the `retry_fallback_applied` and `retry_fallback_succeeded`
				 * events before and after the resume.
				 */
				const acrossResume = (
					commandTarget: string,
					options: { before?: Array<"ok" | "fail">; afterResume?: string } = {},
				) =>
					withoutAmbientCredentials(async () => {
						const authStorage = createInMemoryAuthStorage();
						authStoragesToClose.push(authStorage);
						const modelRegistry = registryWith(authStorage, {});
						authStorage.keys.setRuntime("anthropic", "anthropic-key");
						dropOpenai(modelRegistry);
						const settings = Settings.isolated({
							"retry.fallbackChains": { [flat.id]: [chainEntry] },
							"retry.fallbackNotice": true,
						});
						const storage = new FileSessionStorage();
						const sessionDir = path.join(tempDir, `resume-${Snowflake.next()}`);
						const base = {
							cwd: tempDir,
							agentDir: tempDir,
							authStorage,
							modelRegistry,
							settings,
							disableExtensionDiscovery: true,
							extensions: [],
							skills: [],
							contextFiles: [],
							promptTemplates: [],
							slashCommands: [],
							enableMCP: false,
							enableLsp: false,
							skipPythonPreflight: true,
							rules: [],
							preloadedCustomToolPaths: [],
							toolNames: ["read"],
						};
						const eventsIn = (session: AgentSession) => {
							const events = { applied: 0, succeeded: 0 };
							session.subscribe(event => {
								if (event.type === "retry_fallback_applied") events.applied++;
								if (event.type === "retry_fallback_succeeded") events.succeeded++;
							});
							return events;
						};
						const runCommand = (session: AgentSession, target: string) =>
							executeAcpBuiltinSlashCommand(`/model ${target}`, {
								session,
								sessionManager: session.sessionManager,
								settings,
								cwd: tempDir,
								output: () => {},
								refreshCommands: () => {},
								reloadPlugins: async () => {},
							});
						/** One prompt whose every request fails with a 400. */
						const failedPrompt = async (session: AgentSession) => {
							const mock = createMockModel({
								handler: () => ({ throw: "400 invalid_request_error: the request was malformed" }),
							});
							session.agent.streamFn = mock.stream;
							try {
								await session.prompt("fails");
								await session.waitForIdle();
							} catch {}
						};
						const manager = SessionManager.create(tempDir, sessionDir, storage, { suppressBreadcrumb: true });
						const first = (
							await createAgentSession({ ...base, sessionManager: manager, modelPattern: startSelector })
						).session;
						let file: string | undefined;
						const before = eventsIn(first);
						try {
							await runCommand(first, commandTarget);
							for (const [index, outcome] of (options.before ?? ["ok", "ok"]).entries()) {
								if (outcome === "fail") await failedPrompt(first);
								else await promptModels(first, `before ${index}`);
							}
							await manager.flush();
							file = manager.getSessionFile();
						} finally {
							await first.dispose();
						}
						if (!file) throw new Error("Expected a session file to resume");
						const reopened = await SessionManager.open(file, path.join(sessionDir, "resumed"), storage, {
							throwIfMissing: true,
							suppressBreadcrumb: true,
						});
						const resumed = (await createAgentSession({ ...base, sessionManager: reopened })).session;
						const after = eventsIn(resumed);
						try {
							if (options.afterResume) await runCommand(resumed, options.afterResume);
							const requests = [
								...(await promptModels(resumed, "third")),
								...(await promptModels(resumed, "fourth")),
							];
							return {
								notices: reopened
									.getBranch()
									.filter(
										entry =>
											entry.type === "custom_message" && entry.customType === MODEL_FALLBACK_NOTICE_TYPE,
									).length,
								before,
								after,
								requests,
								isFallback: resumed.servingModel?.isFallback,
							};
						} finally {
							await resumed.dispose();
							vi.restoreAllMocks();
						}
					});

				test("a resumed session announces a selector's fallback no second time", async () => {
					// Two answered prompts delivered the notice and the success before the resume.
					expect(await acrossResume(flat.id)).toEqual({
						notices: 1,
						before: { applied: 1, succeeded: 1 },
						after: { applied: 0, succeeded: 0 },
						requests: [chainEntry, chainEntry],
						isFallback: true,
					});
				});

				test("a resumed session after a failed first fallback request announces and reports success then", async () => {
					// The 400 left only an error reply: nothing was served, and no notice reached the transcript.
					expect(await acrossResume(flat.id, { before: ["fail"] })).toEqual({
						notices: 1,
						before: { applied: 1, succeeded: 0 },
						after: { applied: 1, succeeded: 1 },
						requests: [chainEntry, chainEntry],
						isFallback: true,
					});
				});

				test("a resumed session delivers a notice the session had only queued", async () => {
					// One answered prompt served the fallback, but its notice waited for a next request that never came.
					expect(await acrossResume(flat.id, { before: ["ok"] })).toEqual({
						notices: 1,
						before: { applied: 1, succeeded: 1 },
						after: { applied: 0, succeeded: 0 },
						requests: [chainEntry, chainEntry],
						isFallback: true,
					});
				});

				test("a resumed session announces a new fallback the person chose after the resume", async () => {
					// The control: `/model <selector>` again records a new change, which is announced in full.
					expect(await acrossResume(flat.id, { afterResume: flat.id })).toEqual({
						notices: 2,
						before: { applied: 1, succeeded: 1 },
						after: { applied: 1, succeeded: 1 },
						requests: [chainEntry, chainEntry],
						isFallback: true,
					});
				});

				test("a resumed session on a model named outright announces nothing", async () => {
					// The control: no selector fallback, so no notice and no event on either side of the resume.
					expect(await acrossResume(chainEntry)).toEqual({
						notices: 0,
						before: { applied: 0, succeeded: 0 },
						after: { applied: 0, succeeded: 0 },
						requests: [chainEntry, chainEntry],
						isFallback: false,
					});
				});

				test("a prewalk target arms the chain's entry", async () => {
					const { prewalk, output } = await runTyped(`/prewalk ${flat.id}`, [chainEntry]);
					expect(prewalk).toBe(chainEntry);
					expect(output[0]).toContain(`Model "${flat.id}" not started`);
					expect(output[1]).toContain(`Prewalk on: switching to ${chainEntry}`);
				});

				test("a configured prewalk target arms the chain's entry", async () => {
					// `prewalk.into` reaches the session's own resolution, not the slash command's; a fresh main
					// session arms it (`resetForNewSession`).
					const armed = await withSession(
						[chainEntry],
						{ "prewalk.into": flat.id, "prewalk.enabled": true },
						async ({ session }) => {
							await session.newSession();
							const target = session.getPrewalkState()?.target;
							return target ? `${target.provider}/${target.id}` : undefined;
						},
					);
					expect(armed).toBe(chainEntry);
				});

				/** The `prewalk` notices a fresh main session shows for `prewalk.into: <refused selector>`. */
				const configuredPrewalkNotices = (startOn: string) =>
					withSession(
						[chainEntry],
						{ "prewalk.into": flat.id, "prewalk.enabled": true },
						async ({ session }) => {
							const notices: string[] = [];
							session.subscribe(event => {
								if (event.type === "notice" && event.source === "prewalk") notices.push(event.message);
							});
							await session.newSession();
							const target = session.getPrewalkState()?.target;
							return { armed: target ? `${target.provider}/${target.id}` : undefined, notices };
						},
						{ startOn },
					);

				test("a configured prewalk target says the refused model was not started once it arms", async () => {
					const { armed, notices } = await configuredPrewalkNotices(startSelector);
					expect(armed).toBe(chainEntry);
					expect(notices).toEqual([expect.stringContaining(`Model "${flat.id}" not started`)]);
				});

				test("a configured prewalk target the session already runs on arms nothing and shows no chain notice", async () => {
					// The resolution's notice is the caller's to show after its no-op check: a target the session already
					// runs on is no handoff, and only says so.
					const { armed, notices } = await configuredPrewalkNotices(chainEntry);
					expect(armed).toBeUndefined();
					expect(notices).toEqual([expect.stringContaining("already matches the active model")]);
				});

				test("`/prewalk` to the model the session runs on shows no chain notice", async () => {
					const output = await withSession(
						[chainEntry],
						{},
						async ({ session, settings }) => {
							const lines: string[] = [];
							await executeAcpBuiltinSlashCommand(`/prewalk ${flat.id}`, {
								session,
								sessionManager: session.sessionManager,
								settings,
								cwd: tempDir,
								output: (text: string) => {
									lines.push(text);
								},
								refreshCommands: () => {},
								reloadPlugins: async () => {},
							});
							return lines;
						},
						{ startOn: chainEntry },
					);
					expect(output.some(line => line.includes("not started"))).toBe(false);
				});

				test("`/model` still refuses where the chain is empty", async () => {
					// The control: with nothing to serve, the refusal stands and the session keeps its model.
					const { model, output } = await runTyped(`/model ${flat.id}`, []);
					expect(model).toBe(startSelector);
					expect(output[0]).toContain(`Unknown model: ${flat.id}`);
				});

				// The same selector where keyed `openai` lists its other models but not this id: `resolveCliModel` finds
				// no `openai` model and no refused match, and startup refuses the same kilo copy and serves the chain, so
				// the three typed paths ask startup's question and serve it too.
				describe("where the keyed provider lists other models", () => {
					const listsOthers = { openaiListsOthers: true };

					test("`/model` serves the chain", async () => {
						const { model, output } = await runTyped(`/model ${flat.id}`, [chainEntry], listsOthers);
						expect(model).toBe(chainEntry);
						expect(output[0]).toContain(`Model "${flat.id}" not started`);
						expect(output[1]).toBe(`Model set to ${chainEntry}.`);
					});

					test("`/switch` serves the chain", async () => {
						const { model, output } = await runTyped(`/switch ${flat.id}`, [chainEntry], listsOthers);
						expect(model).toBe(chainEntry);
						expect(output[0]).toContain(`Model "${flat.id}" not started`);
						expect(output[1]).toBe(`Session-only model: ${chainEntry}.`);
					});

					test("`/prewalk` arms the chain's entry", async () => {
						const { prewalk, output } = await runTyped(`/prewalk ${flat.id}`, [chainEntry], listsOthers);
						expect(prewalk).toBe(chainEntry);
						expect(output[0]).toContain(`Model "${flat.id}" not started`);
					});

					test("`/model` still refuses where the chain is empty", async () => {
						const { model, output } = await runTyped(`/model ${flat.id}`, [], listsOthers);
						expect(model).toBe(startSelector);
						expect(output[0]).toContain(`Unknown model: ${flat.id}`);
					});
				});

				// A role alias whose model is the refused copy, and whose own chain holds a keyed entry: startup serves
				// the role's chain (`a role with its own chain still serves it, unchanged`), so the typed alias reads that
				// chain too, by the role's key, not by the typed text's.
				describe("as a role alias", () => {
					const roleSettings = {
						settings: {
							modelRoles: { review: flat.id },
							"retry.fallbackChains": { review: [chainEntry] },
						},
					};

					test("`/model @review` serves the role's chain", async () => {
						const { model, output } = await runTyped("/model @review", [], roleSettings);
						expect(model).toBe(chainEntry);
						expect(output[0]).toContain('Model "@review" not started');
						expect(output[1]).toBe(`Model set to ${chainEntry}.`);
					});

					test("`/switch @review` serves the role's chain", async () => {
						const { model, output } = await runTyped("/switch @review", [], roleSettings);
						expect(model).toBe(chainEntry);
						expect(output[0]).toContain('Model "@review" not started');
						expect(output[1]).toBe(`Session-only model: ${chainEntry}.`);
					});

					test("`/prewalk @review` arms the role's chain entry", async () => {
						const { prewalk, output } = await runTyped("/prewalk @review", [], roleSettings);
						expect(prewalk).toBe(chainEntry);
						expect(output[0]).toContain('Model "@review" not started');
					});

					test("`/model @review` still refuses where the role's chain is empty", async () => {
						const { model, output } = await runTyped("/model @review", [], {
							settings: { modelRoles: { review: flat.id }, "retry.fallbackChains": { review: [] } },
						});
						expect(model).toBe(startSelector);
						expect(output[0]).toContain("Unknown model: @review");
					});
				});
			});
		});
	});

	test("asks every registered spelling of a typed provider name for credentials", () => {
		// Two discovery providers that differ only in case, each with an empty roster;
		// only `GW` holds a key. Registration order must not decide the answer.
		const keyed = (order: string[]) => {
			const authStorage = createInMemoryAuthStorage();
			authStoragesToClose.push(authStorage);
			authStorage.keys.setRuntime("GW", "gw-key");
			const modelsPath = path.join(tempDir, "models.yml");
			fs.writeFileSync(
				modelsPath,
				[
					"providers:",
					...order.flatMap(name => [
						`  ${name}:`,
						"    api: openai-completions",
						"    baseUrl: http://127.0.0.1:1/v1",
						"    discovery:",
						"      type: openai-models-list",
					]),
				].join("\n"),
			);
			const modelRegistry = new ModelRegistry(authStorage, modelsPath, {
				fetch: async () => new Response("", { status: 404 }),
			});
			return [
				modelRegistry.hasConfiguredProviderAuth("gw"),
				...["gw", "GW", "Gw"].map(name => modelRegistry.hasConfiguredProviderNameAuth(name)),
			];
		};
		// The same with two extension providers registered at runtime.
		const runtimeKeyed = (order: string[]) => {
			const authStorage = createInMemoryAuthStorage();
			authStoragesToClose.push(authStorage);
			authStorage.keys.setRuntime("GW", "gw-key");
			const modelsPath = path.join(tempDir, "models.yml");
			fs.rmSync(modelsPath, { force: true });
			const modelRegistry = new ModelRegistry(authStorage, modelsPath, {
				fetch: async () => new Response("", { status: 404 }),
			});
			for (const name of order) {
				modelRegistry.registerProvider(name, {
					baseUrl: "http://127.0.0.1:1/v1",
					api: "openai-completions",
					fetchDynamicModels: async () => [],
				});
			}
			return [
				modelRegistry.hasConfiguredProviderAuth("gw"),
				...["gw", "GW", "Gw"].map(name => modelRegistry.hasConfiguredProviderNameAuth(name)),
			];
		};
		expect([
			keyed(["gw", "GW"]),
			keyed(["GW", "gw"]),
			runtimeKeyed(["gw", "GW"]),
			runtimeKeyed(["GW", "gw"]),
		]).toEqual([
			[false, true, true, true],
			[false, true, true, true],
			[false, true, true, true],
			[false, true, true, true],
		]);
	});

	test("a subagent's retry chain leaves out a later pattern its usable provider lacks", async () => {
		const flat = getBundledModels("kilo").find(
			model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
		);
		if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
		await withoutAmbientCredentials(async () => {
			const authStorage = createInMemoryAuthStorage();
			authStoragesToClose.push(authStorage);
			authStorage.keys.setRuntime("openai", "openai-key");
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
				fetch: async () => new Response("", { status: 404 }),
			});
			const settings = Settings.isolated({});
			const { session } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
				modelPattern: ["anthropic/claude-sonnet-4-5", flat.id],
				modelPatternFallbackRole: "subagent:probe",
			});
			try {
				expect(session.model?.provider).toBe("anthropic");
				expect(cfgRetryFallbackChains.get(settings)["subagent:probe"] ?? []).toEqual([]);
			} finally {
				await session.dispose();
			}
		});
	});

	test("rehydrates credential-scoped caches after credentials change", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const provider = "opencode-go";
		const baseUrl = "https://opencode.ai/zen/go/v1";
		const cacheDbPath = path.join(tempDir, "models.db");
		const firstModel = buildModel({
			id: "first-credential-model",
			name: "First Credential Model",
			api: "openai-responses",
			provider,
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		authStorage.keys.setRuntime(provider, "first-key");
		writeModelCache(
			resolveModelCacheProviderId(provider, { apiKey: "first-key" }),
			Date.now(),
			[firstModel],
			true,
			"",
			cacheDbPath,
		);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		await modelRegistry.hydrateCredentialScopedModelCaches();
		expect(modelRegistry.find(provider, firstModel.id)).toBeDefined();

		const secondModel = buildModel({
			...firstModel,
			id: "second-credential-model",
			name: "Second Credential Model",
		});
		authStorage.keys.setRuntime(provider, "second-key");
		writeModelCache(
			resolveModelCacheProviderId(provider, { apiKey: "second-key" }),
			Date.now(),
			[secondModel],
			true,
			"",
			cacheDbPath,
		);

		await modelRegistry.hydrateCredentialScopedModelCaches();
		expect(modelRegistry.find(provider, secondModel.id)).toBeDefined();
	});

	test("does not silently fallback when explicit modelPattern is unresolved", async () => {
		const { session, modelFallbackMessage } = await createAgentSession(
			buildSessionOptions("missing-provider/missing-model"),
		);

		try {
			expect(session.model).toBeUndefined();
			expect(modelFallbackMessage).toBe('Model "missing-provider/missing-model" not found');
		} finally {
			await session.dispose();
		}
	});

	test("names the provider's near ids when a deferred provider-qualified pattern stays unresolved", async () => {
		const { session, modelFallbackMessage } = await createAgentSession(
			buildSessionOptions("runtime-provider/runtime-modl"),
		);

		try {
			expect(session.model).toBeUndefined();
			expect(modelFallbackMessage).toContain('Model "runtime-provider/runtime-modl" not found');
			expect(modelFallbackMessage).toContain("Did you mean runtime-provider/runtime-model");
		} finally {
			await session.dispose();
		}
	});

	test("does not resolve a disabled provider through deferred subagent model selection", async () => {
		const settings = Settings.isolated({ disabledProviders: ["runtime-provider"] });
		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-model"),
			settings,
			modelPatternAuthFallback: "runtime-provider/runtime-fallback-model",
		});

		try {
			expect(session.model).toBeUndefined();
			expect(modelFallbackMessage).toBe('Model "runtime-provider/runtime-model" not found');
		} finally {
			await session.dispose();
		}
	});

	test("advances past a disabled first selector to an enabled discovery-backed model", async () => {
		// A disabled provider's model already sits in the static catalog, so
		// resolveCliModel resolves the first selector against the full registry. If
		// that match short-circuited the deferred discovery refresh, the enabled
		// second selector (only reachable after a models.yml discovery fetch) would
		// never be discovered and dispatch would report it as not found.
		const disabledModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!disabledModel) {
			throw new Error("Expected bundled anthropic model");
		}
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const modelsPath = path.join(tempDir, "disabled-first-models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					gateway: {
						baseUrl: "http://127.0.0.1:9995",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);
		let modelListCalls = 0;
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9995/v1/models") {
				modelListCalls++;
				return Response.json({ data: [{ id: "dynamic-model", context_length: 65_536 }] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const modelRegistry = new ModelRegistry(authStorage, modelsPath, { fetch: fetchMock });

		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ disabledProviders: [disabledModel.provider] }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern: [`${disabledModel.provider}/${disabledModel.id}`, "gateway/dynamic-model"],
		});

		try {
			expect(modelListCalls).toBeGreaterThan(0);
			expect(session.model?.provider).toBe("gateway");
			expect(session.model?.id).toBe("dynamic-model");
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("serves a subagent's run on the auth fallback when its requested model has no working credentials", async () => {
		const parentModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!parentModel) {
			throw new Error("Expected bundled anthropic parent model");
		}
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime(parentModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "fallback-models.yml"));
		const getApiKeySpy = vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async requested => {
			if (requested.provider === "runtime-provider") return undefined;
			if (requested.provider === parentModel.provider) return "test-key";
			return undefined;
		});
		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern: "runtime-provider/runtime-model",
			modelPatternAuthFallback: `${parentModel.provider}/${parentModel.id}`,
		});

		try {
			// Startup writes the requested model; the run's route choice passes over it for its missing key.
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
			expect(await promptModels(session)).toEqual([`${parentModel.provider}/${parentModel.id}`]);
		} finally {
			await session.dispose();
			getApiKeySpy.mockRestore();
		}
	});

	function subagentSessionOptions(
		modelRegistry: ModelRegistry,
		authStorage: AuthStorage,
		settings: Settings,
		modelPattern: string,
		parentPattern: string,
	) {
		return {
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			agentName: "astra-api",
			modelPattern,
			modelPatternAuthFallback: parentPattern,
			modelPatternFallbackRole: "subagent:unavailable",
			modelPatternChainFallback: true,
		};
	}

	/**
	 * `keyedModelIds` key a model; `pooledMissModelIds` make its lookup reject the
	 * way a session restricted to an OAuth account pool
	 * (`task.agentAccountPools`) does when no permitted account can serve, which
	 * is a rejection rather than an `undefined` key.
	 */
	function registryWithKeys(keyedModelIds: readonly string[], pooledMissModelIds: readonly string[] = []) {
		const parentModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!parentModel) {
			throw new Error("Expected bundled anthropic parent model");
		}
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime(parentModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "unavailable-models.yml"));
		// A bare id matches that id on any provider; `provider/id` matches one model.
		const matches = (ids: readonly string[], requested: Model<Api>) =>
			ids.includes(requested.id) || ids.includes(`${requested.provider}/${requested.id}`);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async requested => {
			if (matches(pooledMissModelIds, requested)) {
				throw new AIError.MissingApiKeyError(
					requested.provider,
					`No API key for provider: ${requested.provider} (session is restricted to its OAuth account pool and none of those accounts is available)`,
				);
			}
			if (requested.provider === parentModel.provider) return "test-key";
			return matches(keyedModelIds, requested) ? "runtime-key" : undefined;
		});
		return { authStorage, modelRegistry, parentPattern: `${parentModel.provider}/${parentModel.id}` };
	}

	async function creationError(promise: Promise<unknown>): Promise<string> {
		try {
			const created = (await promise) as { session: { dispose(): Promise<void> } };
			await created.session.dispose();
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		throw new Error("Expected session creation to be refused");
	}

	type RunRequest = { model: string; reasoning: Effort | undefined };

	function selectorOf(model: Model | undefined): string | undefined {
		return model && `${model.provider}/${model.id}`;
	}

	/** Whether this test's retry waits already take no time (`mockSchedulerWaitWithClock`, once per test). */
	let schedulerClockMocked = false;

	/**
	 * Sends one prompt and returns each request's model and effort, and the turn's failure when it fails: the
	 * prompt's rejection, else the error its last reply ended on. The run's route choice (the router, over the
	 * requested model and its candidates) installs the route before the run's first request, which a mock
	 * answers. Retry waits take no time.
	 */
	async function promptOutcome(
		session: AgentSession,
		text = "Work",
	): Promise<{ requests: RunRequest[]; failure: string | undefined }> {
		const requests: RunRequest[] = [];
		const mock = createMockModel({ handler: { content: ["ok"] } });
		session.agent.streamFn = (model, context, streamOptions) => {
			requests.push({ model: `${model.provider}/${model.id}`, reasoning: streamOptions?.reasoning });
			return mock.stream(model, context, streamOptions);
		};
		if (!schedulerClockMocked) {
			mockSchedulerWaitWithClock();
			schedulerClockMocked = true;
		}
		let failure: string | undefined;
		try {
			await session.prompt(text);
			await session.waitForIdle();
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
		const last = session.messages.at(-1);
		return { requests, failure: failure ?? (last?.role === "assistant" ? last.errorMessage : undefined) };
	}

	async function promptRequests(session: AgentSession, text?: string): Promise<RunRequest[]> {
		return (await promptOutcome(session, text)).requests;
	}

	async function promptModels(session: AgentSession, text?: string): Promise<string[]> {
		return (await promptRequests(session, text)).map(request => request.model);
	}

	test("serves a subagent model without working credentials that no chain key owns on the parent's model, and marks the run a fallback", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys([]);

		const { session, modelFallbackMessage } = await createAgentSession(
			subagentSessionOptions(
				modelRegistry,
				authStorage,
				Settings.isolated(),
				"runtime-provider/runtime-model",
				parentPattern,
			),
		);

		try {
			// Startup records the requested model only; the reply records the route that answered it.
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			const modelChange = session.sessionManager.getEntries().find(entry => entry.type === "model_change");
			expect(modelChange).toMatchObject({ model: "runtime-provider/runtime-model" });
			expect(modelFallbackMessage).toBeUndefined();
			expect(await promptModels(session)).toEqual([parentPattern]);
			expect(selectorOf(session.model)).toBe(parentPattern);
			expect(session.servingModel?.isFallback).toBe(true);
		} finally {
			await session.dispose();
		}
	});

	test("serves the chain's next model when a pooled subagent model's key lookup is rejected", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(
			["runtime-fallback-model"],
			["runtime-provider/runtime-model"],
		);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "runtime-provider/runtime-model": ["runtime-provider/runtime-fallback-model"] },
		});

		const { session } = await createAgentSession(
			subagentSessionOptions(modelRegistry, authStorage, settings, "runtime-provider/runtime-model", parentPattern),
		);

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
		} finally {
			await session.dispose();
		}
	});

	test("serves a pooled subagent model whose own chain is empty on the parent's model", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys([], ["runtime-provider/runtime-model"]);
		const settings = Settings.isolated({ "retry.fallbackChains": { "runtime-provider/runtime-model": [] } });

		const { session } = await createAgentSession(
			subagentSessionOptions(modelRegistry, authStorage, settings, "runtime-provider/runtime-model", parentPattern),
		);

		try {
			// An empty own chain names no fallback; the parent's model is still the last candidate.
			expect(await promptModels(session)).toEqual([parentPattern]);
		} finally {
			await session.dispose();
		}
	});

	test("keeps the requested subagent model when the parent-model fallback's key lookup is rejected", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys([], ["claude-sonnet-4-5"]);
		const settings = Settings.isolated();

		const { session, modelFallbackMessage } = await createAgentSession(
			subagentSessionOptions(modelRegistry, authStorage, settings, "runtime-provider/runtime-model", parentPattern),
		);

		try {
			expect(`${session.model?.provider}/${session.model?.id}`).toBe("runtime-provider/runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("runs a chain entry's explicit effort over the agent default when it serves a subagent model without working credentials", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "runtime-provider/runtime-model": ["runtime-provider/runtime-fallback-model:high"] },
		});

		// The task executor passes the agent definition's default as `thinkingLevel`.
		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model",
				parentPattern,
			),
			thinkingLevel: Effort.Low,
		});

		try {
			expect(await promptRequests(session)).toEqual([
				{ model: "runtime-provider/runtime-fallback-model", reasoning: Effort.High },
			]);
		} finally {
			await session.dispose();
		}
	});

	test("keeps a requested `auto` level on a bare chain entry that serves a subagent model without working credentials", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "runtime-provider/runtime-model": ["runtime-provider/runtime-fallback-model"] },
		});

		// The agent default (`low`) would apply if the bare entry lost the
		// requested `auto`.
		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model:auto",
				parentPattern,
			),
			thinkingLevel: Effort.Low,
		});

		try {
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
			expect(session.isAutoThinking).toBe(true);
		} finally {
			await session.dispose();
		}
	});

	test("keeps a requested `auto` level on a bare chain entry that a subagent requests in place of a model absent from the catalog", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "runtime-provider/absent-model": ["runtime-provider/runtime-fallback-model"] },
		});

		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/absent-model:auto",
				parentPattern,
			),
			thinkingLevel: Effort.Low,
		});

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-fallback-model");
			expect(session.isAutoThinking).toBe(true);
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
		} finally {
			await session.dispose();
		}
	});

	test("serves a subagent without the spawn opt-in on the plain credential fallback, as cold revival does, under an empty chain", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys([]);
		const settings = Settings.isolated({ "retry.fallbackChains": { "runtime-provider/runtime-model": [] } });

		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model",
				parentPattern,
			),
			modelPatternFallbackRole: undefined,
			modelPatternChainFallback: undefined,
		});

		try {
			expect(await promptModels(session)).toEqual([parentPattern]);
		} finally {
			await session.dispose();
		}
	});

	test("serves a subagent model without working credentials whose own chain is empty on the parent's model", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys([]);
		const settings = Settings.isolated({ "retry.fallbackChains": { "runtime-provider/runtime-model": [] } });

		const { session } = await createAgentSession(
			subagentSessionOptions(modelRegistry, authStorage, settings, "runtime-provider/runtime-model", parentPattern),
		);

		try {
			expect(await promptModels(session)).toEqual([parentPattern]);
		} finally {
			await session.dispose();
		}
	});

	test("sends no request for a held subagent model without working credentials: no configured chain, no parent's model", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": {
				"runtime-provider/runtime-model": ["runtime-provider/runtime-fallback-model"],
				"runtime-provider/*": ["runtime-provider/runtime-fallback-model"],
				default: ["runtime-provider/runtime-fallback-model"],
			},
		});

		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model",
				parentPattern,
			),
			exclusiveRetryFallbackRole: "subagent:unavailable",
		});

		try {
			const { requests, failure } = await promptOutcome(session);
			expect(requests).toEqual([]);
			expect(failure).toContain("No API key found for runtime-provider");
		} finally {
			await session.dispose();
		}
	});

	test("serves a held subagent on a later named model, not on its chain, when the first has no working credentials", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "runtime-provider/runtime-model": [parentPattern] },
		});

		const { session, modelFallbackMessage } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model,runtime-provider/runtime-fallback-model",
				parentPattern,
			),
			exclusiveRetryFallbackRole: "subagent:unavailable",
		});

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
		} finally {
			await session.dispose();
		}
	});

	const highOnlyProviderExtension: ExtensionFactory = pi => {
		pi.registerProvider("effort-provider", {
			baseUrl: "https://effort.example.com/v1",
			apiKey: "EFFORT_KEY",
			api: "openai-completions",
			models: [
				{
					id: "high-only",
					name: "High Only",
					reasoning: true,
					thinking: { mode: "effort", efforts: [Effort.High] },
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
	};

	test("sends no request when the parent-model fallback of a subagent model without working credentials has no effort under task.maxEffort", async () => {
		const { authStorage, modelRegistry } = registryWithKeys(["high-only"]);

		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				Settings.isolated(),
				"runtime-provider/runtime-model",
				"effort-provider/high-only",
			),
			extensions: [providerExtension, highOnlyProviderExtension],
			taskEffort: "lo",
			thinkingLevelCeiling: Effort.Low,
		});

		try {
			const { requests, failure } = await promptOutcome(session);
			expect(requests).toEqual([]);
			expect(failure).toContain("No API key found for runtime-provider");
		} finally {
			await session.dispose();
		}
	});

	test("passes over a fallback chain candidate for a subagent model that cannot honor task.maxEffort", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["high-only", "runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": {
				"runtime-provider/runtime-model": ["effort-provider/high-only", "runtime-provider/runtime-fallback-model"],
			},
		});

		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model",
				parentPattern,
			),
			extensions: [providerExtension, highOnlyProviderExtension],
			taskEffort: "lo",
			thinkingLevelCeiling: Effort.Low,
		});

		try {
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
		} finally {
			await session.dispose();
		}
	});

	test("passes over a fallback chain candidate whose configured key does not resolve for a subagent model without working credentials", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": {
				"runtime-provider/runtime-model": ["ladder-provider/ladder", "runtime-provider/runtime-fallback-model"],
			},
		});

		// The ladder provider has a key configured, which resolves to nothing (an
		// expired token, a failing `!command`): starting on it would fail the
		// first request while a later entry can serve.
		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model",
				parentPattern,
			),
			extensions: [providerExtension, ladderProviderExtension],
		});

		try {
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
		} finally {
			await session.dispose();
		}
	});

	const ladderProviderConfig: ProviderConfigInput = {
		baseUrl: "https://ladder.example.com/v1",
		apiKey: "LADDER_KEY",
		api: "openai-completions",
		models: [
			{
				id: "ladder",
				name: "Ladder",
				reasoning: true,
				thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
	};

	const ladderProviderExtension: ExtensionFactory = pi => {
		pi.registerProvider("ladder-provider", ladderProviderConfig);
	};

	// Each row is a distinct source of the level the spawn would have started
	// the requested model at; without it restoration sends no effort and the
	// provider picks its default, whatever task.maxEffort allows. The executor
	// sets the task.maxEffort ceiling only for an `effort` spawn.
	test.each([
		{
			source: "task effort mapped onto its ladder",
			options: { taskEffort: "lo" as const, thinkingLevelCeiling: Effort.Medium },
			expected: Effort.Low,
		},
		{ source: "agent default", options: { thinkingLevel: Effort.Medium }, expected: Effort.Medium },
	])(
		"returns a subagent to its requested model at its $source once its credentials return",
		async ({ options, expected }) => {
			const keyedModelIds = ["runtime-fallback-model"];
			const { authStorage, modelRegistry, parentPattern } = registryWithKeys(keyedModelIds);
			const settings = Settings.isolated({
				"retry.fallbackChains": { "ladder-provider/ladder": ["runtime-provider/runtime-fallback-model"] },
			});

			const { session } = await createAgentSession({
				...subagentSessionOptions(modelRegistry, authStorage, settings, "ladder-provider/ladder", parentPattern),
				extensions: [providerExtension, ladderProviderExtension],
				...options,
			});

			try {
				// The requested model has no working credentials: its chain serves the first run.
				expect(selectorOf(session.requestedModel)).toBe("ladder-provider/ladder");
				expect(await promptModels(session, "First")).toEqual(["runtime-provider/runtime-fallback-model"]);
				// The requested model's credentials become usable before the next prompt.
				keyedModelIds.push("ladder");

				expect(await promptRequests(session, "Follow-up after the requested model's credentials return")).toEqual([
					{ model: "ladder-provider/ladder", reasoning: expected },
				]);
			} finally {
				await session.dispose();
			}
		},
	);

	test("returns a subagent to its requested model named through a provider-less role once its credentials return", async () => {
		const keyedModelIds = ["runtime-fallback-model"];
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(keyedModelIds);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "ladder-provider/ladder": ["runtime-provider/runtime-fallback-model"] },
		});
		// A role value may name a model without its provider, as `modelRoles.task: gpt-x` does.
		// The ladder provider has a key configured, which does not resolve until later.
		settings.setModelRole("probe", "ladder");

		const { session } = await createAgentSession({
			...subagentSessionOptions(modelRegistry, authStorage, settings, "probe", parentPattern),
			extensions: [providerExtension, ladderProviderExtension],
		});

		try {
			expect(selectorOf(session.requestedModel)).toBe("ladder-provider/ladder");
			expect(await promptModels(session, "First")).toEqual(["runtime-provider/runtime-fallback-model"]);
			keyedModelIds.push("ladder");

			expect(await promptModels(session, "Follow-up after the requested model's credentials return")).toEqual([
				"ladder-provider/ladder",
			]);
		} finally {
			await session.dispose();
		}
	});

	// A model absent from the catalog at spawn is never requested: the first entry of its own chain that names a
	// model is. A refresh that adds the absent model later does not move the session to it.
	test("keeps a subagent on the chain entry it requested in place of an absent model once a refresh adds that model", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model", "ladder"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "ladder-provider/ladder": ["runtime-provider/runtime-fallback-model"] },
		});

		const { session } = await createAgentSession(
			subagentSessionOptions(modelRegistry, authStorage, settings, "ladder-provider/ladder", parentPattern),
		);

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-fallback-model");
			modelRegistry.registerProvider("ladder-provider", ladderProviderConfig, "ext://ladder");

			expect(await promptModels(session, "Follow-up after the absent model appears in the catalog")).toEqual([
				"runtime-provider/runtime-fallback-model",
			]);
		} finally {
			await session.dispose();
		}
	});

	test("serves a non-empty fallback chain for a subagent model without working credentials, and marks the run a fallback", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "runtime-provider/runtime-model": ["runtime-provider/runtime-fallback-model"] },
		});

		const { session, modelFallbackMessage } = await createAgentSession(
			subagentSessionOptions(modelRegistry, authStorage, settings, "runtime-provider/runtime-model", parentPattern),
		);

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			const modelChange = session.sessionManager.getEntries().find(entry => entry.type === "model_change");
			expect(modelChange).toMatchObject({ model: "runtime-provider/runtime-model" });
			expect(modelFallbackMessage).toBeUndefined();
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
			expect(session.servingModel?.isFallback).toBe(true);
		} finally {
			await session.dispose();
		}
	});

	// Startup no longer picks a model: the requested model's candidates are the patterns after it, then the subagent's
	// default chain, then the parent's model, and the run takes the first that can serve.
	test("serves a subagent model without working credentials on its default chain before the parent's model", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-fallback-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": { default: ["runtime-provider/runtime-fallback-model"] },
		});

		const { session } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model",
				parentPattern,
			),
			modelPatternDefaultFallbackChain: ["runtime-provider/runtime-fallback-model"],
		});

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
		} finally {
			await session.dispose();
		}
	});

	test("serves the provider wildcard chain that owns a subagent model without working credentials", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["mirror-provider/runtime-model"]);
		const settings = Settings.isolated({ "retry.fallbackChains": { "runtime-provider/*": ["mirror-provider/*"] } });
		const mirrorProviderExtension: ExtensionFactory = pi => {
			pi.registerProvider("mirror-provider", {
				baseUrl: "https://mirror.example.com/v1",
				apiKey: "MIRROR_KEY",
				api: "openai-completions",
				models: [
					{
						id: "runtime-model",
						name: "Mirrored Runtime Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 8192,
					},
				],
			});
		};

		const { session, modelFallbackMessage } = await createAgentSession({
			...subagentSessionOptions(
				modelRegistry,
				authStorage,
				settings,
				"runtime-provider/runtime-model",
				parentPattern,
			),
			extensions: [providerExtension, mirrorProviderExtension],
		});

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
			expect(await promptModels(session)).toEqual(["mirror-provider/runtime-model"]);
			expect(session.servingModel?.isFallback).toBe(true);
		} finally {
			await session.dispose();
		}
	});

	test("serves a routed chain entry for a subagent model without working credentials on its route", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["openrouter/z-ai/glm-4.7"]);
		authStorage.keys.setRuntime("openrouter", "openrouter-key");
		const settings = Settings.isolated({
			"retry.fallbackChains": { "runtime-provider/runtime-model": ["openrouter/z-ai/glm-4.7@chutes"] },
		});

		const { session } = await createAgentSession(
			subagentSessionOptions(modelRegistry, authStorage, settings, "runtime-provider/runtime-model", parentPattern),
		);

		try {
			expect(await promptModels(session)).toEqual(["openrouter/z-ai/glm-4.7"]);
			expect(session.model && formatModelStringWithRouting(session.model)).toBe("openrouter/z-ai/glm-4.7@chutes");
		} finally {
			await session.dispose();
		}
	});

	test("refuses a subagent model absent from the catalog whose fallback chain is empty", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-model"]);
		const settings = Settings.isolated({ "retry.fallbackChains": { "nosuch-provider/never-model": [] } });

		const message = await creationError(
			createAgentSession(
				subagentSessionOptions(modelRegistry, authStorage, settings, "nosuch-provider/never-model", parentPattern),
			),
		);

		expect(message).toContain("astra-api");
		expect(message).toContain("nosuch-provider/never-model");
	});

	test("requests the first model of its chain in place of a subagent model absent from the catalog", async () => {
		const { authStorage, modelRegistry, parentPattern } = registryWithKeys(["runtime-model"]);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "nosuch-provider/never-model": ["runtime-provider/runtime-model"] },
		});

		const { session } = await createAgentSession(
			subagentSessionOptions(modelRegistry, authStorage, settings, "nosuch-provider/never-model", parentPattern),
		);

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-model"]);
		} finally {
			await session.dispose();
		}
	});

	/** A held subagent's deferred list of two models, with working credentials for `credentialedIds` only. */
	function createHeldDeferredSession(credentialedIds: readonly string[]) {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "held-models.yml"));
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async requested =>
			requested.provider === "runtime-provider" && credentialedIds.includes(requested.id) ? "test-key" : undefined,
		);
		return createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern: ["runtime-provider/runtime-model", "runtime-provider/runtime-fallback-model"],
			modelPatternFallbackRole: "subagent:held",
			modelPatternDefaultFallbackChain: [],
			// The hold (`task.namedModelFallback` off) reaches createAgentSession as the subagent's exclusive role.
			exclusiveRetryFallbackRole: "subagent:held",
		});
	}

	test("serves a held deferred list on its first entry with working credentials", async () => {
		const { session, modelFallbackMessage } = await createHeldDeferredSession(["runtime-fallback-model"]);
		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
		} finally {
			await session.dispose();
		}
	});

	test("sends no request for a held deferred list when none of its entries has working credentials", async () => {
		const { session } = await createHeldDeferredSession([]);
		try {
			const { requests, failure } = await promptOutcome(session);
			expect(requests).toEqual([]);
			expect(failure).toContain("No API key found for runtime-provider");
		} finally {
			await session.dispose();
		}
	});

	test("resolves deferred role-alias modelPattern after extension providers register", async () => {
		const settings = Settings.isolated();
		settings.setModelRole("smol", "runtime-provider/runtime-model");

		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions("@smol"),
			settings,
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("resolves deferred bare configured role names after extension providers register", async () => {
		const settings = Settings.isolated();
		settings.setModelRole("task", "runtime-provider/runtime-model");

		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions("task"),
			settings,
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("resolves deferred suffixed bare configured roles after extension providers register", async () => {
		const settings = Settings.isolated();
		settings.setModelRole("task", "runtime-provider/runtime-fallback-model");
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "cli-models.yml"));
		const parsed = parseArgs(["--model", "task:high"]);
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
		});
		try {
			const cliOptions = await buildCliSessionOptions(
				parsed,
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			expect(cliOptions.modelPattern).toBe("task:high");

			const { session, modelFallbackMessage } = await createAgentSession({
				...cliOptions,
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				disableExtensionDiscovery: true,
				extensions: [providerExtension],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});

			try {
				expect(session.model?.provider).toBe("runtime-provider");
				expect(session.model?.id).toBe("runtime-fallback-model");
				expect(session.thinkingLevel).toBe(Effort.High);
				expect(modelFallbackMessage).toBeUndefined();
			} finally {
				await session.dispose();
			}
		} finally {
			exitSpy.mockRestore();
		}
	});

	test("defers bare role chains when an earlier candidate may be registered by extensions", async () => {
		const fallbackModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!fallbackModel) {
			throw new Error("Expected bundled anthropic fallback model");
		}
		const settings = Settings.isolated();
		settings.setModelRole("task", `runtime-provider/runtime-model,${fallbackModel.provider}/${fallbackModel.id}`);
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "role-chain-models.yml"));
		const parsed = parseArgs(["--model", "task"]);
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
		});
		try {
			const cliOptions = await buildCliSessionOptions(
				parsed,
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			expect(cliOptions.model).toBeUndefined();
			expect(cliOptions.modelPattern).toBe("task");

			const { session, modelFallbackMessage } = await createAgentSession({
				...cliOptions,
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				disableExtensionDiscovery: true,
				extensions: [providerExtension],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});

			try {
				expect(session.model?.provider).toBe("runtime-provider");
				expect(session.model?.id).toBe("runtime-model");
				expect(modelFallbackMessage).toBeUndefined();
			} finally {
				await session.dispose();
			}
		} finally {
			exitSpy.mockRestore();
		}
	});

	test("prefers authenticated providers for deferred bare role candidates", async () => {
		const settings = Settings.isolated({
			modelProviderOrder: ["aimlapi", "openai"],
		});
		settings.setModelRole("task", "missing-provider/missing-model,gpt-4o-mini");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai", "test-key");
		authStoragesToClose.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "ambiguous-role-models.yml"));
		const parsed = parseArgs(["--model", "task"]);
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
		});
		try {
			const cliOptions = await buildCliSessionOptions(
				parsed,
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			expect(cliOptions.model).toBeUndefined();
			expect(cliOptions.modelPattern).toBe("task");

			const { session } = await createAgentSession({
				...cliOptions,
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});

			try {
				expect(session.model?.provider).toBe("openai");
				expect(session.model?.id).toBe("gpt-4o-mini");
			} finally {
				await session.dispose();
			}
		} finally {
			exitSpy.mockRestore();
		}
	});

	test("uses a configured suffixed role fallback when its primary model is unavailable", async () => {
		const settings = Settings.isolated({
			"retry.fallbackChains": {
				slow: ["missing-provider/missing-fallback", "runtime-provider/runtime-fallback-model"],
			},
		});
		settings.setModelRole("slow", "missing-provider/missing-model");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("runtime-provider", "test-key");
		authStoragesToClose.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "missing-role-models.yml"));
		const parsed = parseArgs(["--model", "slow:low"]);
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
		});
		try {
			const cliOptions = await buildCliSessionOptions(
				parsed,
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			expect(cliOptions.modelPattern).toBe("slow:low");

			const { session, modelFallbackMessage } = await createAgentSession({
				...cliOptions,
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				disableExtensionDiscovery: true,
				extensions: [providerExtension],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});

			try {
				expect(session.model?.provider).toBe("runtime-provider");
				expect(session.model?.id).toBe("runtime-fallback-model");
				// `low` differs from the fallback model's default (`high`), so this
				// proves the suffix is inherited rather than the model default applied.
				expect(session.thinkingLevel).toBe(Effort.Low);
				expect(modelFallbackMessage).toBeUndefined();
			} finally {
				await session.dispose();
			}
		} finally {
			exitSpy.mockRestore();
		}
	});

	test("uses the configured default fallback before an arbitrary authenticated model", async () => {
		const settings = Settings.isolated({
			"retry.modelFallback": true,
			"retry.fallbackChains": {
				default: ["runtime-provider/runtime-fallback-model"],
			},
		});
		settings.setModelRole("default", "missing-provider/missing-model:low");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("runtime-provider", "test-key");
		authStoragesToClose.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "default-fallback-models.yml"));

		const { session, modelFallbackMessage } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-fallback-model");
			expect(session.thinkingLevel).toBe(Effort.Low);
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("uses a default fallback whose provider authenticates only through a cross-provider env alias", async () => {
		const fallbackId = DEFAULT_MODEL_PER_PROVIDER["xai-oauth"];
		const settings = Settings.isolated({
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: [`xai-oauth/${fallbackId}`] },
		});
		settings.setModelRole("default", "missing-provider/missing-model");
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "alias-fallback-models.yml"));
		const originalXaiApiKey = Bun.env.XAI_API_KEY;
		const originalXaiOauthToken = Bun.env.XAI_OAUTH_TOKEN;
		// XAI_API_KEY authenticates `xai-oauth` requests through an alias, but
		// default availability ignores that alias and offers `xai` instead.
		Bun.env.XAI_API_KEY = "xai-env-key";
		delete Bun.env.XAI_OAUTH_TOKEN;
		try {
			const { session, modelFallbackMessage } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});
			try {
				expect(session.model?.provider).toBe("xai-oauth");
				expect(session.model?.id).toBe(fallbackId);
				expect(modelFallbackMessage).toBeUndefined();
			} finally {
				await session.dispose();
			}
		} finally {
			if (originalXaiApiKey === undefined) delete Bun.env.XAI_API_KEY;
			else Bun.env.XAI_API_KEY = originalXaiApiKey;
			if (originalXaiOauthToken === undefined) delete Bun.env.XAI_OAUTH_TOKEN;
			else Bun.env.XAI_OAUTH_TOKEN = originalXaiOauthToken;
		}
	});

	test("preserves deferred bare role fallback chains", async () => {
		const settings = Settings.isolated();
		settings.setModelRole("task", "runtime-provider/runtime-model,runtime-provider/runtime-fallback-model");

		const { session, modelFallbackMessage } = await createAgentSession({
			...buildSessionOptions("task"),
			modelPatternFallbackRole: "subagent:deferred",
			settings,
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
			expect(session.settings.getModelRole("subagent:deferred")).toBe("runtime-provider/runtime-model");
			expect(cfgRetryFallbackChains.get(session.settings)["subagent:deferred"]).toEqual([
				"runtime-provider/runtime-fallback-model",
			]);
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test.each([
		["depleted", "runtime-model"],
		["reserve", "runtime-m"],
	] as const)(
		"passes over a %s requested model at its first run, to the next model of its list",
		async (state, pattern) => {
			const settings = Settings.isolated({
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": "confirm",
			});
			settings.setModelRole("task", `${pattern},runtime-provider/runtime-fallback-model`);
			const options = buildSessionOptions("task");
			vi.spyOn(options.authStorage.health, "model").mockImplementation(async (_provider, healthOptions) =>
				healthOptions.modelId === "runtime-model"
					? { state, accounts: [{ credentialId: 1, credentialType: "oauth", state }] }
					: { state: "healthy", accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy" }] },
			);
			const { session, modelFallbackMessage } = await createAgentSession({
				...options,
				modelPatternFallbackRole: "subagent:usage-aware",
				settings,
				hasUI: false,
			});
			try {
				expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
				expect(modelFallbackMessage).toBeUndefined();
				expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
			} finally {
				await session.dispose();
			}
		},
	);

	test("sends nothing to a depleted fallback when every model of the list is depleted", async () => {
		const settings = Settings.isolated({
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "confirm",
		});
		settings.setModelRole("task", "runtime-provider/runtime-model,runtime-provider/runtime-fallback-model");
		const options = buildSessionOptions("task");
		vi.spyOn(options.authStorage.health, "model").mockResolvedValue({
			state: "depleted",
			accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
		});

		const { session } = await createAgentSession({
			...options,
			modelPatternFallbackRole: "subagent:usage-aware-terminal",
			settings,
			hasUI: false,
		});
		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			const { requests } = await promptOutcome(session);
			expect(requests.map(request => request.model)).not.toContain("runtime-provider/runtime-fallback-model");
		} finally {
			await session.dispose();
		}
	});

	test("defers ACP reserve fallback until prompt-time capabilities are configured", async () => {
		const settings = Settings.isolated({
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "confirm",
		});
		settings.setModelRole("task", "runtime-provider/runtime-model,runtime-provider/runtime-fallback-model");
		const options = buildSessionOptions("task");
		vi.spyOn(options.authStorage.health, "model").mockImplementation(async (_provider, healthOptions) =>
			healthOptions.modelId === "runtime-model"
				? {
						state: "reserve",
						accounts: [
							{
								credentialId: 1,
								credentialType: "oauth",
								state: "reserve",
								remainingFraction: 0.05,
							},
						],
					}
				: { state: "healthy", accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy" }] },
		);
		const { session } = await createAgentSession({
			...options,
			modelPatternFallbackRole: "subagent:usage-aware-acp",
			settings,
			hasUI: false,
			deferUsageReserveConfirmation: true,
		});
		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
		} finally {
			await session.dispose();
		}
	});

	test("enforces fail-closed reserve policy at the run without requiring a fallback candidate", async () => {
		const settings = Settings.isolated({
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "fail-closed",
		});
		const options = buildSessionOptions("runtime-provider/runtime-model");
		vi.spyOn(options.authStorage.health, "model").mockResolvedValue({
			state: "reserve",
			accounts: [{ credentialId: 1, credentialType: "oauth", state: "reserve", remainingFraction: 0.05 }],
		});

		const { session } = await createAgentSession({ ...options, settings, hasUI: false });
		try {
			const { requests, failure } = await promptOutcome(session);
			expect(requests).toEqual([]);
			// The run's route hook ends the run with the usage check's refusal: the prompt resolves, the stop says why.
			expect(failure).toBeUndefined();
			expect(session.lastRouteStop).toMatchObject({ code: "no_route", retryable: false });
			expect(session.lastRouteStop?.reason).toContain("reserve policy is fail-closed");
		} finally {
			await session.dispose();
		}
	});

	test("installs fallback chain for remaining deferred subagent modelPattern candidates", async () => {
		const { session } = await createAgentSession({
			...buildSessionOptions(["runtime-provider/runtime-model", "runtime-provider/runtime-fallback-model"]),
			modelPatternFallbackRole: "subagent:deferred",
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
			expect(session.settings.getModelRole("subagent:deferred")).toBe("runtime-provider/runtime-model");
			expect(cfgRetryFallbackChains.get(session.settings)["subagent:deferred"]).toEqual([
				"runtime-provider/runtime-fallback-model",
			]);
		} finally {
			await session.dispose();
		}
	});

	// The spawn's default chain is the session's tail after the requested model's own chain (it is not written
	// into the role's installed chain): while the requested model cools, the run goes to it.
	test("serves a deferred singleton modelPattern on its inherited default chain while it cools", async () => {
		const settings = Settings.isolated({
			"retry.fallbackChains": {
				default: ["runtime-provider/runtime-fallback-model"],
			},
		});
		settings.setModelRole("default", "runtime-provider/runtime-fallback-model");
		const options = buildSessionOptions("runtime-provider/runtime-model");
		vi.spyOn(options.modelRegistry, "getApiKey").mockResolvedValue("runtime-key");
		const { session } = await createAgentSession({
			...options,
			settings,
			modelPatternFallbackRole: "subagent:deferred-default",
			modelPatternDefaultFallbackChain: ["runtime-provider/runtime-fallback-model"],
		});

		try {
			expect(selectorOf(session.requestedModel)).toBe("runtime-provider/runtime-model");
			expect(session.settings.getModelRole("subagent:deferred-default")).toBe("runtime-provider/runtime-model");
			options.modelRegistry.suppressSelector("runtime-provider/runtime-model", Date.now() + 60_000);
			expect(await promptModels(session)).toEqual(["runtime-provider/runtime-fallback-model"]);
		} finally {
			options.modelRegistry.clearSuppressedSelectors();
			await session.dispose();
		}
	});

	test("keeps an explicitly empty inherited chain empty for a deferred singleton sharing the default model", async () => {
		const primary = "runtime-provider/runtime-model";
		const fallback = "runtime-provider/runtime-fallback-model";
		const role = "subagent:deferred-empty";
		const ownerSettings = () => {
			const settings = Settings.isolated({ "retry.fallbackChains": { default: [fallback] } });
			settings.setModelRole("default", primary);
			return settings;
		};
		// Live chain lookup on the primary: the persisted role must win over `default`, which shares the model.
		const chainFor = (session: AgentSession) => {
			const recovery = new TurnRecovery({
				model: () => session.model,
				thinkingLevel: () => undefined,
				sessionManager: session.sessionManager,
				settings: session.settings,
				modelRegistry: session.modelRegistry,
				configWarnings: [],
			} as unknown as TurnRecoveryHost);
			const keys = recovery.retryFallbackChainKeys(primary);
			const candidates = keys.flatMap(key =>
				recovery.findRetryFallbackCandidates(key, primary).map(candidate => candidate.raw),
			);
			return { keys, candidates };
		};
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const { session } = await createAgentSession({
			...buildSessionOptions(primary),
			settings: ownerSettings(),
			sessionManager,
			modelPatternFallbackRole: role,
			modelPatternDefaultFallbackChain: [],
		});

		let retryFallback: RetryFallbackRole | undefined;
		try {
			expect(chainFor(session)).toEqual({ keys: [role], candidates: [] });

			// A runtime fallback answers; resume must still restore the primary as the default.
			session.sessionManager.appendModelChange(fallback, EPHEMERAL_MODEL_CHANGE_ROLE, true);
			session.sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "done" }],
				api: "openai-completions",
				provider: "runtime-provider",
				model: "runtime-fallback-model",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			});
			const context = session.sessionManager.buildSessionContext();
			expect(getRestorableSessionModels(context.models, session.sessionManager.getLastModelChangeRole())).toEqual([
				primary,
			]);

			// Switching back to the primary is temporary too; the role's empty chain must still own it.
			session.sessionManager.appendModelChange(primary, EPHEMERAL_MODEL_CHANGE_ROLE);
			expect(chainFor(session)).toEqual({ keys: [role], candidates: [] });
			retryFallback = getRetryFallbackRole(session.settings, role);
		} finally {
			await session.dispose();
		}
		if (!retryFallback) throw new Error("Expected the deferred role's retry fallback");

		// Cold revival reopens the transcript and reinstalls the persisted role before resuming.
		const reviveSettings = ownerSettings();
		installRetryFallbackRole(reviveSettings, role, retryFallback);
		const { session: revived } = await createAgentSession({
			...buildSessionOptions(primary),
			settings: reviveSettings,
			sessionManager: await SessionManager.open(sessionFile, undefined, undefined, { throwIfMissing: true }),
		});
		try {
			expect(`${revived.model?.provider}/${revived.model?.id}`).toBe(primary);
			expect(chainFor(revived)).toEqual({ keys: [role], candidates: [] });
		} finally {
			await revived.dispose();
		}
	});

	test("splits deferred comma-delimited modelPattern and installs fallback chain", async () => {
		const { session } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-model,runtime-provider/runtime-fallback-model"),
			modelPatternFallbackRole: "subagent:deferred",
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
			expect(session.settings.getModelRole("subagent:deferred")).toBe("runtime-provider/runtime-model");
			expect(cfgRetryFallbackChains.get(session.settings)["subagent:deferred"]).toEqual([
				"runtime-provider/runtime-fallback-model",
			]);
		} finally {
			await session.dispose();
		}
	});

	test("does not apply default role thinking override when modelPattern is explicit", async () => {
		const settings = Settings.isolated({ defaultThinkingLevel: Effort.Low });
		settings.setModelRole("smol", "runtime-provider/runtime-fallback-model");
		settings.setModelRole("default", "@smol:high");

		const { session } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-fallback-model"),
			settings,
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-fallback-model");
			expect(session.thinkingLevel).toBe(Effort.Low);
		} finally {
			await session.dispose();
		}
	});

	test("clamps a max default thinking level to the model's ladder ceiling", async () => {
		const settings = Settings.isolated({ defaultThinkingLevel: "max" });

		const { session } = await createAgentSession({
			...buildSessionOptions("runtime-provider/runtime-fallback-model"),
			settings,
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-fallback-model");
			// The extension model has no explicit ladder; the inferred fallback tops
			// out at xhigh, so the real max level clamps down.
			expect(session.thinkingLevel).toBe(Effort.XHigh);
		} finally {
			await session.dispose();
		}
	});

	test.each(["pending", "failed"])(
		"selects the settings default model without waiting for %s usage prefetch or validating auth",
		async prefetchState => {
			const defaultModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!defaultModel) {
				throw new Error("Expected bundled anthropic default model");
			}

			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime(defaultModel.provider, "test-key");
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const settings = Settings.isolated();
			settings.setModelRole("default", `${defaultModel.provider}/${defaultModel.id}`);

			const getApiKeySpy = vi
				.spyOn(modelRegistry, "getApiKey")
				.mockRejectedValue(new Error("settings default model should not validate auth during startup"));
			const pendingPrefetch = Promise.withResolvers<void>();
			const prefetchSpy = vi
				.spyOn(authStorage.keys, "prefetchUsage")
				.mockImplementation(() =>
					prefetchState === "pending"
						? pendingPrefetch.promise
						: Promise.reject(new Error("Usage prefetch unavailable")),
				);

			try {
				const { session } = await createAgentSession({
					cwd: tempDir,
					agentDir: tempDir,
					authStorage,
					modelRegistry,
					settings,
					sessionManager: SessionManager.inMemory(),
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					skipPythonPreflight: true,
					rules: [],
					preloadedCustomToolPaths: [],
					toolNames: ["read"],
				});

				try {
					expect(session.model?.provider).toBe(defaultModel.provider);
					expect(session.model?.id).toBe(defaultModel.id);
					expect(getApiKeySpy).not.toHaveBeenCalled();
					expect(prefetchSpy).toHaveBeenCalledWith(defaultModel.provider, session.sessionId, {
						baseUrl: defaultModel.baseUrl,
						modelId: defaultModel.id,
						accountIds: undefined,
					});
				} finally {
					await session.dispose();
				}
			} finally {
				pendingPrefetch.resolve();
				prefetchSpy.mockRestore();
				getApiKeySpy.mockRestore();
				authStorage.close();
			}
		},
	);

	test.each([
		// Not in the catalog at all.
		["anthropic/claude-sonnet-9-9", "not found"],
		// In the catalog, but its provider has no credentials here.
		["google/gemini-2.5-pro", "is unavailable (no credentials, or not in enabledModels)"],
	] as const)(
		"names a configured default %s that does not resolve instead of switching silently",
		async (configured, reason) => {
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "test-key");
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const settings = Settings.isolated();
			settings.setModelRole("default", configured);

			try {
				const { session, modelFallbackMessage } = await createAgentSession({
					cwd: tempDir,
					agentDir: tempDir,
					authStorage,
					modelRegistry,
					settings,
					sessionManager: SessionManager.inMemory(),
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					skipPythonPreflight: true,
					rules: [],
					preloadedCustomToolPaths: [],
					toolNames: ["read"],
				});

				try {
					expect(session.model).toBeDefined();
					expect(modelFallbackMessage).toContain(`Default model ${configured} ${reason}`);
					expect(modelFallbackMessage).toContain(`${session.model?.provider}/${session.model?.id}`);
				} finally {
					await session.dispose();
				}
			} finally {
				authStorage.close();
			}
		},
	);

	test("refreshes cached llama.cpp vision metadata for the startup default model", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		const modelsPath = path.join(tempDir, "llama-vision-models.yml");
		const cacheDbPath = path.join(tempDir, "models.db");
		const cachedModel = buildModel({
			id: "vision-model",
			name: "vision-model",
			provider: "llama.cpp",
			api: "openai-responses",
			baseUrl: "http://127.0.0.1:8080",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 32768,
		});
		writeModelCache("llama.cpp", Date.now(), [cachedModel], true, "", cacheDbPath);

		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({ data: [{ id: "vision-model", object: "model", meta: { n_ctx: 239104 } }] }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: {
							n_ctx: 239104,
							params: { max_tokens: -1, n_predict: -1 },
						},
						modalities: { vision: true },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const modelRegistry = new ModelRegistry(authStorage, modelsPath, { fetch: fetchMock });
		const settings = Settings.isolated();
		settings.setModelRole("default", "llama.cpp/vision-model");

		expect(modelRegistry.find("llama.cpp", "vision-model")?.input).toEqual(["text"]);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			expect(session.model?.input).toEqual(["text", "image"]);
			expect(modelRegistry.find("llama.cpp", "vision-model")?.input).toEqual(["text", "image"]);
		} finally {
			await session.dispose();
		}
	});

	test("restores the saved session model without resolving auth over the network", async () => {
		// Regression: `restoreSessionModel` probed each saved-model candidate with
		// the async `getApiKey`, which refreshes OAuth tokens and hits the auth
		// broker. When the broker was unreachable that blocked resume for the full
		// ~10s refresh timeout — the "Still starting … restoreSessionModel" hang.
		// Selection now uses the synchronous, side-effect-free `hasConfiguredAuth`
		// probe; the real key is resolved lazily per request via the resolver.
		const savedModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!savedModel) {
			throw new Error("Expected bundled anthropic default model");
		}

		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime(savedModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		const targetSessionFile = path.join(tempDir, "resume-saved-model.jsonl");
		const timestamp = "2026-06-01T00:00:00.000Z";
		await Bun.write(
			targetSessionFile,
			`${[
				{ type: "session", version: 3, id: "resume-saved", timestamp, cwd: tempDir },
				{
					type: "model_change",
					id: "default-model",
					parentId: null,
					timestamp,
					model: `${savedModel.provider}/${savedModel.id}`,
					role: "default",
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const sessionManager = await SessionManager.open(targetSessionFile, path.join(tempDir, "resume-saved-sessions"));

		// A rejecting getApiKey stands in for the unreachable broker / hanging
		// OAuth refresh: if startup awaits it to pick the restore model, it surfaces.
		const getApiKeySpy = vi
			.spyOn(modelRegistry, "getApiKey")
			.mockRejectedValue(new Error("startup model restore must not resolve auth over the network"));

		try {
			const { session } = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				sessionManager,
				settings: Settings.isolated(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});

			try {
				expect(session.model?.provider).toBe(savedModel.provider);
				expect(session.model?.id).toBe(savedModel.id);
				expect(getApiKeySpy).not.toHaveBeenCalled();
			} finally {
				await session.dispose();
			}
		} finally {
			getApiKeySpy.mockRestore();
		}
	});

	function buildResumeOptions() {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendModelChange("anthropic/missing-model");
		return {
			...buildSessionOptions(""),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml")),
			sessionManager,
			settings: Settings.isolated({ modelRoles: { default: "anthropic/claude-sonnet-4-5" } }),
			extensions: [],
		};
	}

	test("rejects a headless resume instead of substituting the settings default", async () => {
		await expect(createAgentSession(buildResumeOptions())).rejects.toThrow(
			"Could not restore model anthropic/missing-model",
		);
	});

	test("rejects a headless resume instead of selecting the first available model", async () => {
		await expect(createAgentSession({ ...buildResumeOptions(), settings: Settings.isolated() })).rejects.toThrow(
			"Could not restore model anthropic/missing-model",
		);
	});

	test("rejects an interactive resume when retry model fallback is disabled", async () => {
		await expect(
			createAgentSession({
				...buildResumeOptions(),
				hasUI: true,
				settings: Settings.isolated({
					modelRoles: { default: "anthropic/claude-sonnet-4-5" },
					retry: { modelFallback: false },
				}),
			}),
		).rejects.toThrow("Could not restore model anthropic/missing-model");
	});

	test("rejects a resume when tool UI is available but startup fallback warnings are not", async () => {
		await expect(
			createAgentSession({ ...buildResumeOptions(), hasUI: true, allowSessionModelFallback: false }),
		).rejects.toThrow("Could not restore model anthropic/missing-model");
	});

	test("keeps the fallback warning and settings default for an unavailable model of a present provider", async () => {
		const { session, modelFallbackMessage } = await createAgentSession({ ...buildResumeOptions(), hasUI: true });
		try {
			expect(session.model?.provider).toBe("anthropic");
			expect(session.model?.id).toBe("claude-sonnet-4-5");
			expect(modelFallbackMessage).toContain("Could not restore model anthropic/missing-model");
		} finally {
			await session.dispose();
		}
	});

	test("keeps the restore failure when the settings default is also stale on interactive resume", async () => {
		const { session, modelFallbackMessage } = await createAgentSession({
			...buildResumeOptions(),
			hasUI: true,
			settings: Settings.isolated({ modelRoles: { default: "anthropic/claude-sonnet-9-9" } }),
		});
		try {
			expect(session.model).toBeDefined();
			expect(modelFallbackMessage).toContain("Could not restore model anthropic/missing-model");
			expect(modelFallbackMessage).toContain("Default model anthropic/claude-sonnet-9-9 not found");
		} finally {
			await session.dispose();
		}
	});

	test("migrates a retired saved selector to the same model under its new provider", async () => {
		const options = buildResumeOptions();
		options.authStorage.keys.setRuntime("openai", "test-key");
		options.sessionManager = SessionManager.inMemory();
		options.sessionManager.appendModelChange("retired-gateway/openai/gpt-4o-mini");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				"retired-gateway/openai/gpt-4o-mini": ["openai/gpt-4o-mini"],
			},
		});

		const { session, modelFallbackMessage } = await createAgentSession({ ...options, hasUI: true });
		try {
			expect(session.model?.provider).toBe("openai");
			expect(session.model?.id).toBe("gpt-4o-mini");
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("refuses a retired selector whose chain leads to a different model", async () => {
		const options = buildResumeOptions();
		options.sessionManager = SessionManager.inMemory();
		options.sessionManager.appendModelChange("retired-gateway/openai/gpt-4o-mini");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				"retired-gateway/openai/gpt-4o-mini": ["anthropic/claude-sonnet-4-5"],
			},
		});
		// claude-sonnet-4-5 is a different model from gpt-4o-mini: must refuse.
		await expect(createAgentSession({ ...options, hasUI: true })).rejects.toThrow(
			"Could not restore model retired-gateway/openai/gpt-4o-mini",
		);
	});

	test("migrates a retired preferred role before an older saved default", async () => {
		const options = buildResumeOptions();
		options.authStorage.keys.setRuntime("openai", "test-key");
		options.sessionManager = SessionManager.inMemory();
		options.sessionManager.appendModelChange("anthropic/claude-sonnet-4-5");
		options.sessionManager.appendModelChange("retired-gateway/openai/gpt-4o-mini", "task");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				"retired-gateway/openai/gpt-4o-mini": ["openai/gpt-4o-mini"],
			},
		});

		const { session } = await createAgentSession({ ...options, hasUI: true });
		try {
			expect(session.model?.provider).toBe("openai");
			expect(session.model?.id).toBe("gpt-4o-mini");
		} finally {
			await session.dispose();
		}
	});

	test("discovers a cold migration target before resuming a retired selector", async () => {
		const options = buildResumeOptions();
		options.sessionManager = SessionManager.inMemory();
		options.sessionManager.appendModelChange("retired-provider/cached-runtime-model");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				"retired-provider/cached-runtime-model": ["runtime-provider/cached-runtime-model"],
			},
		});

		const { session } = await createAgentSession({
			...options,
			hasUI: true,
			extensions: [dynamicOnlyProviderExtension],
		});
		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("cached-runtime-model");
		} finally {
			await session.dispose();
		}
	});

	test("refuses a retired selector matched only by a wildcard key", async () => {
		const options = buildResumeOptions();
		options.authStorage.keys.setRuntime("openai", "test-key");
		options.sessionManager = SessionManager.inMemory();
		options.sessionManager.appendModelChange("retired-gateway/openai/gpt-4o-mini");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				// Same model name, so the same-name guard would allow it; only a
				// wildcard key is configured, so migration must refuse.
				"retired-gateway/*": ["openai/gpt-4o-mini"],
			},
		});

		await expect(createAgentSession({ ...options, hasUI: true })).rejects.toThrow(
			"Could not restore model retired-gateway/openai/gpt-4o-mini",
		);
	});

	test("refuses a retired selector matched only by a role key", async () => {
		const options = buildResumeOptions();
		options.authStorage.keys.setRuntime("openai", "test-key");
		options.sessionManager = SessionManager.inMemory();
		options.sessionManager.appendModelChange("retired-gateway/openai/gpt-4o-mini");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				// Only the default role chain matches; a role key is not a migration
				// key even when its target has the saved model's name.
				default: ["openai/gpt-4o-mini"],
			},
		});

		await expect(createAgentSession({ ...options, hasUI: true })).rejects.toThrow(
			"Could not restore model retired-gateway/openai/gpt-4o-mini",
		);
	});

	test("names the migration key only when the saved provider was removed", async () => {
		const present = buildResumeOptions();
		present.sessionManager = SessionManager.inMemory();
		present.sessionManager.appendModelChange("anthropic/missing-model");
		await expect(createAgentSession(present)).rejects.toThrow(
			/Could not restore model anthropic\/missing-model\. Use --model to choose a model\.$/,
		);

		const removed = buildResumeOptions();
		removed.sessionManager = SessionManager.inMemory();
		removed.sessionManager.appendModelChange("retired-gateway/openai/gpt-4o-mini");
		await expect(createAgentSession(removed)).rejects.toThrow(/retry\.fallbackChains/);
	});

	test("refuses an interactive resume when every exact migration target is unusable", async () => {
		const options = buildResumeOptions();
		options.sessionManager = SessionManager.inMemory();
		options.sessionManager.appendModelChange("retired-provider/retired-model");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				"retired-provider/retired-model": ["anthropic/missing-model", "google/gemini-2.5-pro"],
			},
		});

		await expect(createAgentSession({ ...options, hasUI: true })).rejects.toThrow(
			"Could not restore model retired-provider/retired-model",
		);
	});

	test.each(["model", "modelPattern"] as const)(
		"honors an explicit %s instead of the unavailable saved model",
		async selection => {
			const options = buildResumeOptions();
			const model = options.modelRegistry.find("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled anthropic default model");
			const { session, modelFallbackMessage } = await createAgentSession({
				...options,
				...(selection === "model" ? { model } : { modelPattern: "anthropic/claude-sonnet-4-5" }),
			});
			try {
				expect(session.model?.provider).toBe("anthropic");
				expect(session.model?.id).toBe("claude-sonnet-4-5");
				expect(modelFallbackMessage).toBeUndefined();
			} finally {
				await session.dispose();
			}
		},
	);

	test("restores an extension-discovered session model before rejecting headless resume", async () => {
		const options = buildResumeOptions();
		options.sessionManager.appendModelChange("runtime-provider/cached-runtime-model");
		const discoveryStarted = Promise.withResolvers<void>();
		const finishDiscovery = Promise.withResolvers<void>();
		const extension: ExtensionFactory = pi => {
			pi.registerProvider("runtime-provider", {
				...dynamicOnlyProviderConfig,
				fetchDynamicModels: async context => {
					discoveryStarted.resolve();
					await finishDiscovery.promise;
					return dynamicOnlyProviderConfig.fetchDynamicModels!(context);
				},
			});
		};
		const startup = createAgentSession({ ...options, extensions: [extension] });
		await discoveryStarted.promise;
		finishDiscovery.resolve();
		const { session, modelFallbackMessage } = await startup;
		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("cached-runtime-model");
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	/** A fresh persisted session on the settings default, ready to switch at runtime. */
	function buildSwitchOptions() {
		return {
			...buildResumeOptions(),
			sessionManager: SessionManager.create(tempDir, path.join(tempDir, "sessions")),
		};
	}

	/** A session file whose only saved model is `model`, holding one user turn. */
	async function writeSavedModelSession(model: string): Promise<string> {
		const sessionFile = path.join(tempDir, `saved-${Snowflake.next()}.jsonl`);
		const timestamp = "2026-06-01T00:00:00.000Z";
		await Bun.write(
			sessionFile,
			`${[
				{ type: "session", version: 3, id: `saved-${Snowflake.next()}`, timestamp, cwd: tempDir },
				{ type: "model_change", id: "model", parentId: null, timestamp, model, role: "default" },
				{
					type: "message",
					id: "user",
					parentId: "model",
					timestamp,
					message: { role: "user", content: "Remember ZEBRA-42.", timestamp: Date.parse(timestamp) },
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		return sessionFile;
	}

	test.each([
		["headless", {}],
		["tool-UI-only", { hasUI: true, allowSessionModelFallback: false }],
		[
			"retry-fallback-disabled UI",
			{
				hasUI: true,
				settings: Settings.isolated({
					modelRoles: { default: "anthropic/claude-sonnet-4-5" },
					retry: { modelFallback: false },
				}),
			},
		],
	] as const)("keeps a %s session when switching to one whose saved model is unavailable", async (_host, host) => {
		const { session } = await createAgentSession({ ...buildSwitchOptions(), ...host });
		try {
			const previousFile = session.sessionFile;
			const target = await writeSavedModelSession("anthropic/missing-model");
			await expect(session.switchSession(target)).rejects.toThrow("Could not restore model anthropic/missing-model");
			expect(session.sessionFile).toBe(previousFile);
			expect(session.messages).toEqual([]);
			expect(session.model?.id).toBe("claude-sonnet-4-5");
		} finally {
			await session.dispose();
		}
	});

	test("switches a UI session to an unavailable saved model with a restore warning", async () => {
		const { session } = await createAgentSession({ ...buildSwitchOptions(), hasUI: true });
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(`${event.level}: ${event.message}`);
		});
		try {
			const target = await writeSavedModelSession("anthropic/missing-model");
			await expect(session.switchSession(target)).resolves.toBe(true);
			expect(session.sessionFile).toBe(target);
			expect(session.model?.id).toBe("claude-sonnet-4-5");
			const warning = "Could not restore model anthropic/missing-model. Using anthropic/claude-sonnet-4-5";
			expect(notices).toEqual([`warning: ${warning}`]);

			// A host that re-renders after switching takes the warning itself.
			const reported: string[] = [];
			const next = await writeSavedModelSession("anthropic/missing-model");
			await session.switchSession(next, { onModelFallback: message => reported.push(message) });
			expect(reported).toEqual([warning]);
			expect(notices).toHaveLength(1);
		} finally {
			await session.dispose();
		}
	});

	test("switches through a retired selector to the same model under its new provider", async () => {
		const options = buildSwitchOptions();
		options.authStorage.keys.setRuntime("openai", "test-key");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				"retired-gateway/openai/gpt-4o-mini": ["openai/gpt-4o-mini"],
			},
		});
		const { session } = await createAgentSession({ ...options, hasUI: true });
		try {
			const target = await writeSavedModelSession("retired-gateway/openai/gpt-4o-mini");
			await expect(session.switchSession(target)).resolves.toBe(true);
			expect(session.model?.provider).toBe("openai");
			expect(session.model?.id).toBe("gpt-4o-mini");
		} finally {
			await session.dispose();
		}
	});

	test("keeps the current session when a retired selector has no exact migration key", async () => {
		const options = buildSwitchOptions();
		options.authStorage.keys.setRuntime("openai", "test-key");
		options.settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
			"retry.fallbackChains": {
				default: ["openai/gpt-4o-mini"],
				"retired-provider/*": ["openai/gpt-4o-mini"],
			},
		});
		const { session } = await createAgentSession({ ...options, hasUI: true });
		try {
			const previousFile = session.sessionFile;
			const target = await writeSavedModelSession("retired-provider/retired-model");
			await expect(session.switchSession(target)).rejects.toThrow(
				"Could not restore model retired-provider/retired-model",
			);
			expect(session.sessionFile).toBe(previousFile);
			expect(session.messages).toEqual([]);
			expect(session.model?.provider).toBe("anthropic");
			expect(session.model?.id).toBe("claude-sonnet-4-5");
		} finally {
			await session.dispose();
		}
	});

	test("reloads the current session past a retired selector with no migration key and keeps its model", async () => {
		const { session } = await createAgentSession(buildSwitchOptions());
		try {
			const target = await writeSavedModelSession("anthropic/claude-sonnet-4-5");
			await expect(session.switchSession(target)).resolves.toBe(true);
			session.sessionManager.appendModelChange("retired-provider/retired-model");
			// `reload()` is this switch of the current session file onto itself.
			await expect(session.switchSession(target)).resolves.toBe(true);
			expect(session.sessionFile).toBe(target);
			expect(session.model?.provider).toBe("anthropic");
			expect(session.model?.id).toBe("claude-sonnet-4-5");
		} finally {
			await session.dispose();
		}
	});

	test("restores an extension-discovered model when switching before discovery ran", async () => {
		// UI startup defers runtime discovery until after the first paint, so
		// `/resume` can run before the provider's models exist in the registry.
		const { session } = await createAgentSession({
			...buildSwitchOptions(),
			hasUI: true,
			extensions: [dynamicOnlyProviderExtension],
		});
		try {
			const target = await writeSavedModelSession("runtime-provider/cached-runtime-model");
			await expect(session.switchSession(target)).resolves.toBe(true);
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("cached-runtime-model");
		} finally {
			await session.dispose();
		}
	});

	test("binds an explicit switch model and restores it on the next switch", async () => {
		const { session } = await createAgentSession(buildSwitchOptions());
		try {
			const settingsDefault = session.modelRegistry.find("anthropic", "claude-sonnet-4-5");
			const explicit = session.modelRegistry.find("anthropic", "claude-sonnet-4-6");
			if (!settingsDefault || !explicit) throw new Error("Expected bundled anthropic Sonnet models");
			const target = await writeSavedModelSession("missing-provider/missing-model");
			await expect(session.switchSession(target, { model: explicit })).resolves.toBe(true);
			expect(session.model?.id).toBe("claude-sonnet-4-6");

			// The target recorded the explicit model, so a later switch restores it.
			await session.newSession();
			await session.setModel(settingsDefault);
			await expect(session.switchSession(target)).resolves.toBe(true);
			expect(session.model?.id).toBe("claude-sonnet-4-6");
		} finally {
			await session.dispose();
		}
	});

	test("keeps the current model for a replica switch that mirrors another host's model", async () => {
		const { session } = await createAgentSession(buildSwitchOptions());
		try {
			const target = await writeSavedModelSession("missing-provider/missing-model");
			await expect(session.switchSession(target, { keepModel: true })).resolves.toBe(true);
			expect(session.sessionFile).toBe(target);
			expect(session.model?.id).toBe("claude-sonnet-4-5");
		} finally {
			await session.dispose();
		}
	});

	test("restores a discovery-backed session model instead of falling back to the default role", async () => {
		// Regression: on `omp --resume`, the session-model restore probed
		// candidates only against the static+cached catalog. A discovery-backed
		// provider (models.yml `discovery:`) hasn't been fetched at that point, so
		// the saved model failed to resolve and resume silently downgraded to
		// modelRoles.default. The restore path now triggers a cache-aware
		// discovery refresh when a saved candidate belongs to a discoverable
		// provider.
		const defaultModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!defaultModel) {
			throw new Error("Expected bundled anthropic default model");
		}

		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		// A resolvable default role gives the buggy path a concrete model to wrongly
		// fall back to (mirrors a real config with Claude as the default role).
		authStorage.keys.setRuntime(defaultModel.provider, "test-key");

		const modelsPath = path.join(tempDir, "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					gateway: {
						baseUrl: "http://127.0.0.1:9994",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
					},
					// An unrelated discovery provider: the saved model does not belong
					// to it, so the scoped resume refresh must never fetch its endpoint.
					"other-gateway": {
						baseUrl: "http://127.0.0.1:9993",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);

		let modelListCalls = 0;
		let otherListCalls = 0;
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9994/v1/models") {
				modelListCalls++;
				return Response.json({ data: [{ id: "dynamic-model", context_length: 65_536 }] });
			}
			if (url === "http://127.0.0.1:9993/v1/models") {
				otherListCalls++;
				return Response.json({ data: [{ id: "other-model", context_length: 65_536 }] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const modelRegistry = new ModelRegistry(authStorage, modelsPath, { fetch: fetchMock });

		const targetSessionFile = path.join(tempDir, "resume-discovery-model.jsonl");
		const timestamp = "2026-06-01T00:00:00.000Z";
		await Bun.write(
			targetSessionFile,
			`${[
				{ type: "session", version: 3, id: "resume-discovery", timestamp, cwd: tempDir },
				{
					type: "model_change",
					id: "dynamic-model-change",
					parentId: null,
					timestamp,
					model: "gateway/dynamic-model",
					role: "default",
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const sessionManager = await SessionManager.open(
			targetSessionFile,
			path.join(tempDir, "resume-discovery-sessions"),
		);

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated({ modelRoles: { default: `${defaultModel.provider}/${defaultModel.id}` } }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			expect(modelListCalls).toBeGreaterThan(0);
			expect(otherListCalls).toBe(0);
			expect(session.model?.provider).toBe("gateway");
			expect(session.model?.id).toBe("dynamic-model");
		} finally {
			await session.dispose();
		}
	});

	test("prefers the provider default over catalog order in the startup fallback", async () => {
		// Regression: with an Anthropic key but no configured `default` role and no
		// session/CLI model, the step-4 startup fallback used to pick the first
		// anthropic model in models.json catalog order instead of the provider default.
		const providerDefault = getBundledModel("anthropic", DEFAULT_MODEL_PER_PROVIDER.anthropic);
		const catalogFirst = getBundledModels("anthropic")[0];
		if (!providerDefault || !catalogFirst) {
			throw new Error("Expected bundled anthropic models for fallback regression");
		}

		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		// No `default` model role configured: forces the step-4 startup fallback.
		const settings = Settings.isolated({ enabledModels: ["anthropic/*"] });

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			expect(session.model?.provider).toBe("anthropic");
			expect(session.model?.id).toBe(providerDefault.id);
			expect(session.model?.id).not.toBe(catalogFirst.id);
		} finally {
			await session.dispose();
		}
	});

	test("resolves the default thinking level against the startup fallback model", async () => {
		// Regression: with no configured model, the provider-default fallback kept
		// the settings default thinking level (`high`) unresolved, so a reasoning
		// model without an effort ladder failed its first turn with
		// "Thinking effort high is not supported by devin/swe-1-6".
		const fallbackModel = getBundledModel("devin", "swe-1-6");
		if (!fallbackModel?.reasoning || fallbackModel.thinking) {
			throw new Error("Expected bundled devin/swe-1-6 as a reasoning model without an effort ladder");
		}

		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("devin", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ enabledModels: ["devin/swe-1-6"], defaultThinkingLevel: Effort.High }),
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			expect(session.model?.provider).toBe("devin");
			expect(session.model?.id).toBe("swe-1-6");
			expect(session.thinkingLevel).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	test("caps premium Codex context before a new session starts", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("openai-codex", "codex-oauth-token");

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			settings: Settings.isolated({ extendedContext: false }),
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern: "openai-codex/gpt-5.6-sol",
		});

		try {
			expect(session.model?.provider).toBe("openai-codex");
			expect(session.model?.id).toBe("gpt-5.6-sol");
			expect(session.model?.contextWindow).toBe(272_000);
		} finally {
			await session.dispose();
		}
	});

	test("a subagent with its own compaction override does not inherit a model's compaction-point opt-in", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("openai", "sk-test");
		const root = Settings.isolated({
			extendedContext: false,
			"compaction.modelThresholds": { "openai/gpt-5.6-terra": 400_000 },
		});
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { settings: root });
		const child = createSubagentSettings(
			root,
			compactionThresholdSettings({ thresholdPercent: 80, thresholdTokens: -1 }),
		);
		const open = (settings: Settings) =>
			createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
				modelPattern: "openai/gpt-5.6-terra",
			});

		const { session: parent } = await open(root);
		const { session: subagent } = await open(child);
		try {
			expect(parent.model?.contextWindow).toBe(1_050_000);
			expect(subagent.model?.contextWindow).toBe(272_000);
			// Re-selecting the shared catalog row keeps the subagent on its own tier.
			const row = modelRegistry.find("openai", "gpt-5.6-terra");
			if (!row) throw new Error("Expected bundled gpt-5.6-terra");
			await subagent.setModel(row, "default", { persist: false });
			expect(subagent.model?.contextWindow).toBe(272_000);
		} finally {
			await subagent.dispose();
			await parent.dispose();
		}
	});

	test("a compaction point edit switches the bound window before the next prompt can start", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("openai", "sk-test");
		const settings = Settings.isolated();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern: "openai/gpt-5.6-terra",
		});
		try {
			expect(session.model?.contextWindow).toBe(272_000);
			// Setting listeners run one microtask after the write; no catalog rebuild
			// may be awaited before the bound row carries the new tier.
			cfgCompactionModelThresholds.set(settings, { "openai/gpt-5.6-terra": 400_000 });
			await Promise.resolve();
			expect(session.model?.contextWindow).toBe(1_050_000);
			cfgCompactionModelThresholdsEnabled.set(settings, false);
			await Promise.resolve();
			expect(session.model?.contextWindow).toBe(272_000);
		} finally {
			await session.dispose();
		}
	});

	test("loads model overrides from the supplied agent directory", async () => {
		await Bun.write(
			path.join(tempDir, "models.yml"),
			[
				"providers:",
				"  openai-codex:",
				"    modelOverrides:",
				"      gpt-5.6-sol:",
				"        contextWindow: 123456",
			].join("\n"),
		);
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("openai-codex", "codex-oauth-token");

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			settings: Settings.isolated({ extendedContext: true }),
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			modelPattern: "openai-codex/gpt-5.6-sol",
		});

		try {
			expect(session.model?.provider).toBe("openai-codex");
			expect(session.model?.id).toBe("gpt-5.6-sol");
			expect(session.model?.contextWindow).toBe(123_456);
		} finally {
			await session.dispose();
		}
	});

	test("restores role model max selector from extension provider after startup resume", async () => {
		const defaultModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!defaultModel) {
			throw new Error("Expected bundled anthropic default model");
		}

		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(defaultModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		const targetSessionFile = path.join(tempDir, "resume-extension.jsonl");
		const timestamp = "2026-06-01T00:00:00.000Z";
		await Bun.write(
			targetSessionFile,
			`${[
				{ type: "session", version: 3, id: "resume-ext", timestamp, cwd: tempDir },
				{
					type: "model_change",
					id: "default-model",
					parentId: null,
					timestamp,
					model: `${defaultModel.provider}/${defaultModel.id}`,
					role: "default",
				},
				{
					type: "model_change",
					id: "smol-model",
					parentId: "default-model",
					timestamp,
					model: "runtime-provider/runtime-fallback-model:max",
					role: "smol",
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const sessionManager = await SessionManager.open(targetSessionFile, path.join(tempDir, "sessions"));

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-fallback-model");
			expect(session.thinkingLevel).toBe(Effort.XHigh);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	test("restores extension role model when saved default cannot be restored before extensions load", async () => {
		const settingsDefaultModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!settingsDefaultModel) {
			throw new Error("Expected bundled anthropic default model");
		}

		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(settingsDefaultModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		// Saved default points at a provider that has no usable credentials. The
		// last active role (`smol`) is supplied by the inline extension and is
		// only resolvable once provider registrations are processed.
		const targetSessionFile = path.join(tempDir, "resume-extension-default-missing.jsonl");
		const timestamp = "2026-06-01T00:00:00.000Z";
		await Bun.write(
			targetSessionFile,
			`${[
				{ type: "session", version: 3, id: "resume-ext-no-default", timestamp, cwd: tempDir },
				{
					type: "model_change",
					id: "default-model",
					parentId: null,
					timestamp,
					model: "anthropic/not-available",
					role: "default",
				},
				{
					type: "model_change",
					id: "smol-model",
					parentId: "default-model",
					timestamp,
					model: "runtime-provider/runtime-model",
					role: "smol",
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const sessionManager = await SessionManager.open(targetSessionFile, path.join(tempDir, "sessions-no-default"));

		const settings = Settings.isolated();
		settings.setModelRole("default", `${settingsDefaultModel.provider}/${settingsDefaultModel.id}`);

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			sessionManager,
			settings,
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			expect(session.model?.provider).toBe("runtime-provider");
			expect(session.model?.id).toBe("runtime-model");
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	test("resolves the default role to an extension model in enabledModels instead of silently substituting an in-scope provider (issue #6694)", async () => {
		const configuredModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!configuredModel) {
			throw new Error("Expected bundled anthropic configured model");
		}
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		// The extension provider carries an inline apiKey; the "normally
		// configured" provider needs credentials so it lands in the startup scope.
		authStorage.keys.setRuntime(configuredModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "scope-6694-models.yml"));

		const enabledModels = ["runtime-provider/runtime-model", `${configuredModel.provider}/${configuredModel.id}`];
		const settings = Settings.isolated({ enabledModels });
		settings.setModelRole("default", "runtime-provider/runtime-model");

		// main.ts resolves the model scope BEFORE extensions register providers,
		// so the extension-registered model is dropped and only the configured
		// provider survives into the startup scope.
		const scopedModels = await resolveModelScope(
			enabledModels,
			modelRegistry,
			getModelMatchPreferences(settings),
			settings,
		);
		expect(scopedModels.map(scoped => `${scoped.model.provider}/${scoped.model.id}`)).toEqual([
			`${configuredModel.provider}/${configuredModel.id}`,
		]);

		const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
		});
		try {
			const cliOptions = await buildCliSessionOptions(
				parseArgs([]),
				scopedModels,
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);

			const { session } = await createAgentSession({
				...cliOptions,
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				disableExtensionDiscovery: true,
				extensions: [providerExtension],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});

			try {
				// The configured default role names the extension model, which is
				// itself listed in enabledModels. Once extensions register their
				// providers it must win — not be silently replaced by the other
				// in-scope provider's model.
				expect(session.model?.provider).toBe("runtime-provider");
				expect(session.model?.id).toBe("runtime-model");
			} finally {
				await session.dispose();
			}
		} finally {
			exitSpy.mockRestore();
		}
	});

	test("adds extension models named by enabledModels to the session scope without waiting for background discovery (issue #6694)", async () => {
		const configuredModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!configuredModel) {
			throw new Error("Expected bundled anthropic configured model");
		}
		const configuredSelector = `${configuredModel.provider}/${configuredModel.id}`;
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime(configuredModel.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "scope-extension-models.yml"));
		const settings = Settings.isolated({ enabledModels: ["runtime-provider/*", configuredSelector] });
		const parsed = parseArgs([]);
		const scopeIds = (scope: ReadonlyArray<{ model: { provider: string; id: string } }> | undefined) =>
			scope?.map(scoped => `${scoped.model.provider}/${scoped.model.id}`);

		// main.ts snapshots the scope before extensions register their providers.
		const scopedModels = await resolveScopedModels(parsed, modelRegistry, settings);
		expect(scopeIds(scopedModels)).toEqual([configuredSelector]);

		const cliOptions = await buildCliSessionOptions(
			parsed,
			scopedModels,
			SessionManager.inMemory(),
			modelRegistry,
			settings,
		);
		const { session } = await createAgentSession({
			...cliOptions,
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			disableExtensionDiscovery: true,
			extensions: [providerExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		try {
			// The provider is registered now, but the scoped /models list and the
			// Ctrl+P cycle still hold the startup snapshot.
			expect(scopeIds(session.scopedModels)).toEqual([configuredSelector]);

			// A slow catalog refresh is still in flight; the extension models must
			// not wait for it.
			vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockReturnValue(Promise.withResolvers<void>().promise);
			const rebuilt = await rebuildScopedModels(session, parsed, modelRegistry, settings);

			const expected = [
				"runtime-provider/runtime-model",
				"runtime-provider/runtime-fallback-model",
				configuredSelector,
			];
			expect(scopeIds(session.scopedModels)).toEqual(expected);
			// main.ts announces the startup scope from the returned list.
			expect(scopeIds(rebuilt)).toEqual(expected);
		} finally {
			await session.dispose();
		}
	});

	test("pins the first CLI --models scoped model even when the saved default role is out of scope", async () => {
		const scopedTarget = getBundledModel("openai", "gpt-4o-mini");
		const savedDefault = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!scopedTarget || !savedDefault) {
			throw new Error("Expected bundled openai and anthropic models");
		}
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime(scopedTarget.provider, "test-key");
		authStorage.keys.setRuntime(savedDefault.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "cli-scope-models.yml"));
		const settings = Settings.isolated({});
		settings.setModelRole("default", `${savedDefault.provider}/${savedDefault.id}`);

		const parsed = parseArgs(["--models", `${scopedTarget.provider}/${scopedTarget.id}`]);
		const scopedModels = await resolveModelScope(
			parsed.models ?? [],
			modelRegistry,
			getModelMatchPreferences(settings),
			settings,
		);
		expect(scopedModels.map(scoped => `${scoped.model.provider}/${scoped.model.id}`)).toEqual([
			`${scopedTarget.provider}/${scopedTarget.id}`,
		]);

		const cliOptions = await buildCliSessionOptions(
			parsed,
			scopedModels,
			SessionManager.inMemory(),
			modelRegistry,
			settings,
		);
		// The issue #6694 deferral must NOT apply to an explicit CLI scope:
		// createAgentSession re-resolves the default role against
		// `settings.enabledModels` only and never sees `--models`, so leaving
		// `options.model` unset would let the saved out-of-scope default
		// silently escape the scope the user just asked for.
		expect(cliOptions.model?.provider).toBe(scopedTarget.provider);
		expect(cliOptions.model?.id).toBe(scopedTarget.id);
	});
});
