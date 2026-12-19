import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

// Regression: `--model` used to record the `default` role without its effort,
// so cycling back into that role with ctrl+p ran at the previous role's effort.
describe("--model role override thinking suffix", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = path.join(os.tmpdir(), `pi-cli-role-thinking-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function overriddenDefaultRole(cliArgs: string[]): Promise<string | undefined> {
		const model = getBundledModel("anthropic", "claude-opus-4-5");
		if (!model) throw new Error("expected claude-opus-4-5 to be bundled");
		authStorage.keys.setRuntime(model.provider, "test-key");
		const settings = Settings.isolated();
		settings.setModelRole("default", `${model.provider}/${model.id}:high`);
		// Guards the test run: a resolution failure would exit the process.
		vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
		});

		await buildSessionOptions(parseArgs(cliArgs), [], SessionManager.inMemory(), modelRegistry, settings);

		return settings.getModelRole("default");
	}

	test("keeps the requested effort on the default role", async () => {
		expect(await overriddenDefaultRole(["--model", "anthropic/claude-opus-4-5:low"])).toBe(
			"anthropic/claude-opus-4-5:low",
		);
	});

	test("leaves the role effort unselected when the flag carries no suffix", async () => {
		expect(await overriddenDefaultRole(["--model", "anthropic/claude-opus-4-5"])).toBe("anthropic/claude-opus-4-5");
	});

	test("records the explicit --thinking effort over the --model suffix", async () => {
		expect(await overriddenDefaultRole(["--model", "anthropic/claude-opus-4-5:low", "--thinking", "high"])).toBe(
			"anthropic/claude-opus-4-5:high",
		);
	});

	test("records --thinking on the default role when --model carries no suffix", async () => {
		// The only case where the flag supplies the effort and the suffix does not.
		expect(await overriddenDefaultRole(["--model", "anthropic/claude-opus-4-5", "--thinking", "high"])).toBe(
			"anthropic/claude-opus-4-5:high",
		);
	});

	test("prewalk @default resolves the configured default before --model overrides the session role", async () => {
		const startupModel = getBundledModel("anthropic", "claude-opus-4-5");
		const configuredDefault = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!startupModel || !configuredDefault) throw new Error("expected bundled models");

		authStorage.keys.setRuntime("anthropic", "test-key");

		const settings = Settings.isolated({ defaultThinkingLevel: "auto" });
		settings.setModelRole("default", `${configuredDefault.provider}/${configuredDefault.id}`);

		const options = await buildSessionOptions(
			parseArgs(["--model", `${startupModel.provider}/${startupModel.id}`, "--prewalk-into", "@default"]),
			[],
			SessionManager.inMemory(),
			modelRegistry,
			settings,
		);

		expect(options.model?.id).toBe(startupModel.id);
		expect(options.prewalk?.target.id).toBe(configuredDefault.id);
	});

	test("prewalk bare default resolves the configured default before --model overrides the session role", async () => {
		const startupModel = getBundledModel("anthropic", "claude-opus-4-5");
		const configuredDefault = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!startupModel || !configuredDefault) throw new Error("expected bundled models");

		authStorage.keys.setRuntime("anthropic", "test-key");

		const settings = Settings.isolated({ defaultThinkingLevel: "auto" });
		settings.setModelRole("default", `${configuredDefault.provider}/${configuredDefault.id}`);

		const options = await buildSessionOptions(
			parseArgs(["--model", `${startupModel.provider}/${startupModel.id}`, "--prewalk-into", "default"]),
			[],
			SessionManager.inMemory(),
			modelRegistry,
			settings,
		);

		expect(options.model?.id).toBe(startupModel.id);
		expect(options.prewalk?.target.id).toBe(configuredDefault.id);
	});

	// Regression (#18389): `--model pi/<role>` recorded the session under `default`, so a
	// retryable error walked `fallbackChains.default` instead of the role's own chain.
	describe("role alias retry ownership", () => {
		const lead = "anthropic/claude-opus-4-5";
		const leadFallback = "anthropic/claude-sonnet-4-6";

		function roleSettings(): Settings {
			authStorage.keys.setRuntime("anthropic", "test-key");
			return Settings.isolated({
				modelRoles: { lead },
				"retry.fallbackChains": { lead: [leadFallback], default: ["anthropic/claude-haiku-4-5"] },
			});
		}

		async function retryChainOf(options: CreateAgentSessionOptions) {
			const { session } = await createAgentSession({
				...options,
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const recovery = new TurnRecovery({
					model: () => session.model,
					thinkingLevel: () => undefined,
					sessionManager: session.sessionManager,
					settings: session.settings,
					modelRegistry: session.modelRegistry,
					configWarnings: [],
				} as unknown as TurnRecoveryHost);
				const keys = recovery.retryFallbackChainKeys(lead, session.model);
				return keys.flatMap(key => recovery.findRetryFallbackCandidates(key, lead).map(candidate => candidate.raw));
			} finally {
				await session.dispose();
			}
		}

		test("a new session walks the alias role's chain", async () => {
			const settings = roleSettings();
			const options = await buildSessionOptions(
				parseArgs(["--model", "pi/lead"]),
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			expect(await retryChainOf({ ...options, settings })).toEqual([leadFallback]);
		});

		test("--continue re-owns a branch recorded under default", async () => {
			const settings = roleSettings();
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendModelChange(lead);
			const options = await buildSessionOptions(
				parseArgs(["--continue", "--model", "pi/lead"]),
				[],
				sessionManager,
				modelRegistry,
				settings,
			);
			expect(await retryChainOf({ ...options, settings })).toEqual([leadFallback]);
		});

		test("resuming with an explicit model but no role keeps the recorded role", async () => {
			// Subagent revival passes its model explicitly; it must not demote the run's role to
			// `default`, which shares the model here and would claim the retry.
			const settings = roleSettings();
			settings.setModelRole("default", lead);
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendModelChange(lead);
			sessionManager.appendModelChange(lead, "lead");
			expect(
				await retryChainOf({ model: getBundledModel("anthropic", "claude-opus-4-5"), sessionManager, settings }),
			).toEqual([leadFallback]);
		});
	});

	// `--model review:low` whose role names a model the catalog lacks defers to createAgentSession, where the role's
	// chain supplies the model. A chain entry without a level of its own takes the role's level, so the session runs
	// at `low`, as the role resolved at once does. The deferred selection read that level only from a `provider/id`
	// value, so a bare id (`missing-model-x:low`) lost it and the session ran at its default level.
	describe("a deferred role's level reaches the model its chain supplies", () => {
		const sonnet = "anthropic/claude-sonnet-4-5";

		/** `--model <cliModel>`, `review = <review>`, the `review` chain `[sonnet]`: where it starts, at what level. */
		async function launch(cliModel: string, review: string) {
			authStorage.keys.setRuntime("anthropic", "test-key");
			const settings = Settings.isolated({
				modelRoles: { review },
				"retry.fallbackChains": { review: [sonnet] },
			});
			vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
				throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
			});
			const options = await buildSessionOptions(
				parseArgs(["--model", cliModel]),
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			const { session } = await createAgentSession({
				...options,
				settings,
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const requests: string[] = [];
				const mock = createMockModel();
				session.agent.streamFn = (model, context, streamOptions) => {
					requests.push(`${model.provider}/${model.id}@${streamOptions?.reasoning ?? "-"}`);
					mock.push({ content: ["ok"] });
					return mock.stream(model, context, streamOptions);
				};
				await session.prompt("hi");
				await session.waitForIdle();
				return { deferred: options.model === undefined, thinkingLevel: session.thinkingLevel, requests };
			} finally {
				await session.dispose();
			}
		}

		test.each([
			{
				name: "review:low, deferred",
				cliModel: "review:low",
				review: "missing-model-x",
				deferred: true,
				level: ThinkingLevel.Low,
			},
			{
				name: "@review:low, deferred",
				cliModel: "@review:low",
				review: "missing-model-x",
				deferred: true,
				level: ThinkingLevel.Low,
			},
			{
				name: "review:low, at once (control)",
				cliModel: "review:low",
				review: sonnet,
				deferred: false,
				level: ThinkingLevel.Low,
			},
			{
				name: "review, deferred, no suffix (control)",
				cliModel: "review",
				review: "missing-model-x",
				deferred: true,
				level: ThinkingLevel.High,
			},
		])("$name", async ({ cliModel, review, deferred, level }) => {
			expect(await launch(cliModel, review)).toEqual({
				deferred,
				thinkingLevel: level,
				requests: [`${sonnet}@${level}`],
			});
		});
	});

	// A bare first pattern's level (`missing-model-x:low`) also reaches the model its chain supplies at the default
	// role's startup fallback with no `--model`, and in a task spawn whose selector names a model the catalog lacks.
	// Both read that level only from a `provider/id` value, so a bare id lost it; `anthropic/missing-model-x:low`
	// kept it. Only anthropic is keyed; the `default` chain is `[sonnet, haiku]`.
	describe("a bare pattern's level reaches the model its chain supplies at startup and in a spawn", () => {
		const sonnet = "anthropic/claude-sonnet-4-5";
		const haiku = "anthropic/claude-haiku-4-5";

		/**
		 * A session from `options`, then one prompt whose `failing` model answers 429: where it starts, at what level,
		 * each request with its level, and the level it ends at. A new credential store per run keeps no cooldown.
		 */
		async function run(
			defaultRole: string | undefined,
			options: (settings: Settings, registry: ModelRegistry) => Promise<CreateAgentSessionOptions>,
			failing?: string,
		) {
			const auth = createInMemoryAuthStorage();
			auth.keys.setRuntime("anthropic", "test-key");
			const dir = path.join(tempDir, `bare-level-${Snowflake.next()}`);
			fs.mkdirSync(dir, { recursive: true });
			const registry = new ModelRegistry(auth, path.join(dir, "models.yml"));
			const settings = Settings.isolated({
				...(defaultRole === undefined ? {} : { modelRoles: { default: defaultRole } }),
				"retry.fallbackChains": { default: [sonnet, haiku] },
				"retry.enabled": true,
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 1,
			});
			try {
				const { session } = await createAgentSession({
					...(await options(settings, registry)),
					settings,
					cwd: dir,
					agentDir: dir,
					authStorage: auth,
					modelRegistry: registry,
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					enableMCP: false,
					enableLsp: false,
				});
				try {
					const startModel = session.model ? `${session.model.provider}/${session.model.id}` : null;
					const startLevel = session.thinkingLevel;
					mockSchedulerWaitWithClock();
					const requests: string[] = [];
					const mock = createMockModel();
					session.agent.streamFn = (model, context, streamOptions) => {
						const requested = `${model.provider}/${model.id}`;
						requests.push(`${requested}@${streamOptions?.reasoning ?? "-"}`);
						mock.push(
							requested === failing
								? { throw: "429 rate_limit_error: rate limit exceeded" }
								: { content: ["ok"] },
						);
						return mock.stream(model, context, streamOptions);
					};
					await session.prompt("hi");
					await session.waitForIdle();
					return { startModel, startLevel, requests, endLevel: session.thinkingLevel };
				} finally {
					await session.dispose();
				}
			} finally {
				auth.close();
			}
		}

		const levels = [
			{ name: "a bare id with a level", pattern: "missing-model-x:low", level: ThinkingLevel.Low },
			{
				name: "a provider/id with a level (control)",
				pattern: "anthropic/missing-model-x:low",
				level: ThinkingLevel.Low,
			},
			{ name: "a bare id without a level (control)", pattern: "missing-model-x", level: ThinkingLevel.High },
		];

		// No `--model`: the default role names a model the catalog lacks, so startup serves its chain.
		test.each(levels)("the default role's startup fallback, $name", async ({ pattern, level }) => {
			const launched = await run(
				pattern,
				(settings, registry) =>
					buildSessionOptions(parseArgs([]), [], SessionManager.inMemory(), registry, settings),
				sonnet,
			);
			expect(launched).toEqual({
				startModel: sonnet,
				startLevel: level,
				requests: [`${sonnet}@${level}`, `${haiku}@${level}`],
				endLevel: level,
			});
		});

		// A task spawn (`modelPatternChainFallback`) whose model the catalog lacks takes its configured chain's first entry.
		test.each(levels)("a task spawn, $name", async ({ pattern, level }) => {
			const spawned = await run(undefined, async () => ({
				modelPattern: pattern,
				modelPatternChainFallback: true,
				modelPatternFallbackRole: "subagent:test",
				sessionManager: SessionManager.inMemory(),
			}));
			expect(spawned).toEqual({
				startModel: sonnet,
				startLevel: level,
				requests: [`${sonnet}@${level}`],
				endLevel: level,
			});
		});
	});
});
