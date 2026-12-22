import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { selectorCandidates } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { postmortem, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withoutAmbientCredentials } from "./helpers/ambient-credentials";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

// A role whose every model is on a provider `disabledProviders` turns off walks the role's own chain to its first
// enabled entry, with a notice naming the disabled provider and the entry, wherever a role is resolved: `--model` at
// launch and deferred, a task spawn, `/model`, `/switch`, a prewalk target, `--plan-yolo-into`, and the `default` role
// at startup. With no chain, an empty one, or none of whose entries can serve, it refuses as before. `litprov` comes
// from models.yml (known at launch) or from an extension (registered only while the session is created, so the launch
// defers); `anthropic` is keyed. The rows that run with no chain at all are cli-disabled-extension-provider's.
describe("a role whose every model is on a disabled provider", () => {
	const sonnet = "anthropic/claude-sonnet-4-5";
	const gpt = "openai/gpt-4o";
	// The key each test provider's models.yml entry names: the name of an environment variable, or the key itself.
	const LITPROV_KEY = "LIT_KEY";
	const EXTPROV_KEY = "EXT_KEY";
	const MUX_KEY = "MUX_KEY";
	const provider = {
		baseUrl: "https://invalid.example/v1",
		apiKey: LITPROV_KEY,
		api: "openai-completions" as const,
		models: [
			{
				id: "lit-router",
				name: "lit-router",
				reasoning: false,
				input: ["text" as const],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
	};
	const litExtension: ExtensionFactory = pi => pi.registerProvider("litprov", provider);
	const lateExtension: ExtensionFactory = pi =>
		pi.registerProvider("extprov", {
			...provider,
			apiKey: EXTPROV_KEY,
			models: [{ ...provider.models[0], id: "ext-model", name: "ext-model" }],
		});
	let tempDir: string;

	beforeAll(() => {
		tempDir = path.join(os.tmpdir(), `pi-disabled-role-chain-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterAll(() => {
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	interface Setup {
		/** Where `litprov` comes from: models.yml, or an extension. */
		source: "yml" | "ext";
		/** The command line; `--model review` by default. */
		args?: string[];
		/** `modelRoles`; `review = lit-router` by default. */
		roles?: Record<string, string>;
		/** `retry.fallbackChains`; none by default. */
		chains?: Record<string, string[]>;
		/** The providers with a key; `anthropic` by default. */
		keys?: string[];
		/** `disabledProviders`; `litprov` by default. */
		disabled?: string[];
		/** Other settings. */
		settings?: Record<string, unknown>;
		/** A task spawn of this selector, in place of the launch. */
		spawn?: string;
		/** Register an enabled fallback provider only while creating the session. */
		lateExtension?: boolean;
		/** Model ids of an enabled models.yml provider `mux`, which always has a key (`MUX_KEY`, written with it). */
		mux?: string[];
	}

	type Started = { session: AgentSession; notice: string | undefined; settings: Settings; warnings: string[] };

	/**
	 * Builds the launch's session options from `setup` (`buildSessionOptions`, or a task spawn's), then creates its
	 * session and gives it to `body`. The launch's exit and stderr where it exits, the session's creation error where
	 * that fails, else what `body` returns.
	 */
	const run = <T>(setup: Setup, body: (started: Started) => Promise<T>) =>
		withoutAmbientCredentials(async () => {
			const auth = createInMemoryAuthStorage();
			for (const key of setup.keys ?? ["anthropic"]) auth.keys.setRuntime(key, "test-key");
			const dir = path.join(tempDir, `launch-${Snowflake.next()}`);
			fs.mkdirSync(dir, { recursive: true });
			const modelsPath = path.join(dir, "models.yml");
			if (setup.source === "yml")
				fs.writeFileSync(
					modelsPath,
					Bun.YAML.stringify({
						providers: {
							litprov: provider,
							...(setup.mux
								? {
										mux: {
											...provider,
											apiKey: MUX_KEY,
											models: setup.mux.map(id => ({ ...provider.models[0], id, name: id })),
										},
									}
								: {}),
						},
					}),
				);
			const settings = Settings.isolated({
				modelRoles: setup.roles ?? { review: "lit-router" },
				"retry.fallbackChains": setup.chains ?? {},
				"retry.enabled": true,
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 1,
				disabledProviders: setup.disabled ?? ["litprov"],
				...setup.settings,
			});
			// The registry reads the session's settings, as main.ts builds it: its catalog of models with credentials
			// leaves out the providers `disabledProviders` turns off.
			const registry = new ModelRegistry(auth, modelsPath, {
				fetch: async () => new Response("", { status: 404 }),
				settings,
			});
			const stderr: string[] = [];
			const warnings: string[] = [];
			try {
				vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => {
					throw new Error(`buildSessionOptions exited with ${code}`);
				});
				vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
					throw new Error(`buildSessionOptions exited with ${code}`);
				});
				vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
					stderr.push(String(chunk));
					return true;
				});
				const launched: { options: CreateAgentSessionOptions } | { exit: string } = setup.spawn
					? {
							options: {
								modelPattern: setup.spawn,
								modelPatternChainFallback: true,
								modelPatternFallbackRole: "subagent:test",
								sessionManager: SessionManager.inMemory(),
							},
						}
					: await buildSessionOptions(
							parseArgs(setup.args ?? ["--model", "review"]),
							[],
							SessionManager.inMemory(),
							registry,
							settings,
							warning => warnings.push(warning),
						).then(
							options => ({ options }),
							(error: unknown) => ({ exit: error instanceof Error ? error.message : String(error) }),
						);
				vi.restoreAllMocks();
				if ("exit" in launched) return { exit: launched.exit, stderr: stderr.join("") };
				const created = await createAgentSession({
					...launched.options,
					settings,
					cwd: dir,
					agentDir: dir,
					authStorage: auth,
					modelRegistry: registry,
					sessionManager: launched.options.sessionManager ?? SessionManager.inMemory(),
					onPrewalkWarning: warning => warnings.push(warning),
					disableExtensionDiscovery: true,
					extensions: [
						...(setup.source === "ext" ? [litExtension] : []),
						...(setup.lateExtension ? [lateExtension] : []),
					],
					skills: [],
					contextFiles: [],
					enableMCP: false,
					enableLsp: false,
				}).then(
					result => ({ session: result.session, notice: result.modelFallbackMessage }),
					(error: unknown) => ({ refused: error instanceof Error ? error.message : String(error) }),
				);
				if ("refused" in created) return { refused: created.refused };
				try {
					return await body({ session: created.session, notice: created.notice, settings, warnings });
				} finally {
					await created.session.dispose();
				}
			} finally {
				vi.restoreAllMocks();
				auth.close();
			}
		});

	const modelOf = (session: AgentSession) => (session.model ? `${session.model.provider}/${session.model.id}` : null);

	/**
	 * The model the session started on, its notice, the selector fallback its last model change records, whether it
	 * serves as a fallback, and each request of one prompt (a `litprov` request answers 429).
	 */
	const promptOnce = async ({ session, notice }: Started) => {
		const startModel = modelOf(session);
		const fallbackOf = session.sessionManager.getLastModelChange()?.fallbackOf ?? null;
		const isFallback = session.servingModel?.isFallback === true;
		mockSchedulerWaitWithClock();
		const requests: string[] = [];
		const mock = createMockModel();
		session.agent.streamFn = (model, context, streamOptions) => {
			requests.push(`${model.provider}/${model.id}`);
			mock.push(
				model.provider === "litprov" ? { throw: "429 rate_limit_error: rate limit exceeded" } : { content: ["ok"] },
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
			startModel,
			notice: notice ?? null,
			fallbackOf,
			isFallback,
			requests,
			...(error === undefined ? {} : { error }),
		};
	};

	const launch = (setup: Setup) => run(setup, promptOnce);

	/** The notice for `selector`, served by `entry` of `key`'s chain in place of the disabled `litprov`. */
	const served = (selector: string, entry: string, key: string, disabled = "litprov") =>
		`Model "${selector}" not started (provider "${disabled}" is disabled; remove "${disabled}" from disabledProviders to use it); served by its retry.fallbackChains entry "${entry}" of "${key}"`;

	const refusal = (selector: string) =>
		`Provider "litprov" is disabled. Remove "litprov" from disabledProviders to use "${selector}".`;

	/** What a session started for `selector` on `entry` of `key`'s chain records and does. */
	const startedOnChain = (selector: string, entry: string, chainKey: string, key = chainKey) => {
		const notice = served(selector, entry, key);
		return {
			startModel: entry,
			notice,
			fallbackOf: { selector, chainKey, notice },
			isFallback: true,
			requests: [entry],
		};
	};

	/** The sentence a refusal adds once `key`'s chain was tried and none of `entries` could serve. */
	const triedChain = (key: string, entries: string[]) =>
		`retry.fallbackChains["${key}"] was tried, and none of its entries resolved to a model with credentials on an enabled provider: ${entries.map(entry => `"${entry}"`).join(", ")}.`;

	/**
	 * The refusal of `selector`, with the chain it tried where given: the launch exits with it (models.yml), or the
	 * deferred session has no model and that notice, and its prompt goes nowhere (an extension).
	 */
	const refused = (source: Setup["source"], selector: string, tried?: string) => {
		const text = tried ? `${refusal(selector)} ${tried}` : refusal(selector);
		return source === "yml"
			? { exit: "buildSessionOptions exited with 1", stderr: expect.stringContaining(text) }
			: {
					startModel: null,
					notice: text,
					fallbackOf: null,
					isFallback: false,
					requests: [],
					error: "No model selected.",
				};
	};

	describe("--model, at launch (models.yml) and deferred (an extension)", () => {
		// The role's own chain serves: its first entry is the session's model, as that selector's fallback, with a
		// notice naming the disabled provider and the entry. Nothing goes to `litprov`.
		test.each([
			["yml", "review", "lit-router"],
			["yml", "@review", "lit-router"],
			["yml", "review", "litprov/lit-router"],
			["ext", "review", "lit-router"],
			["ext", "@review", "lit-router"],
			["ext", "review", "litprov/lit-router"],
		] as const)(
			"%s, --model %s, review = %s: starts on the role's chain entry, with the notice",
			async (source, target, review) => {
				expect(
					await launch({
						source,
						args: ["--model", target],
						roles: { review },
						chains: { review: [sonnet] },
					}),
				).toEqual(startedOnChain(target, sonnet, "review"));
			},
		);

		test.each([
			["yml", "review", "lit-router:low"],
			["ext", "review", "lit-router:low"],
			["yml", "review:low", "lit-router"],
			["ext", "review:low", "lit-router"],
			["yml", "review:low", "lit-router:high"],
			["ext", "review:low", "lit-router:high"],
		] as const)("%s, %s with role %s: chain inherits low thinking", async (source, selector, review) => {
			const outcome = await run(
				{ source, args: ["--model", selector], roles: { review }, chains: { review: [sonnet] } },
				async started => {
					const thinking = String(started.session.configuredThinkingLevel());
					return { thinking, ...(await promptOnce(started)) };
				},
			);
			expect(outcome).toEqual({ ...startedOnChain(selector, sonnet, "review"), thinking: "low" });
		});

		test.each(["yml", "ext"] as const)(
			"%s, fallback provided only by an extension: starts on that entry",
			async source => {
				expect(
					await launch({
						source,
						lateExtension: true,
						keys: ["anthropic", "extprov"],
						chains: { review: ["extprov/ext-model"] },
					}),
				).toEqual(startedOnChain("review", "extprov/ext-model", "review"));
			},
		);

		test("a late first entry precedes a known keyed entry", async () => {
			expect(
				await launch({
					source: "yml",
					lateExtension: true,
					keys: ["anthropic", "extprov"],
					chains: { review: ["extprov/ext-model", sonnet] },
				}),
			).toEqual(startedOnChain("review", "extprov/ext-model", "review"));
		});

		// A role with no chain of its own takes `default`'s, as its chain does once the role serves.
		test.each(["yml", "ext"] as const)("%s, review has no key: `default`'s chain serves", async source => {
			expect(await launch({ source, chains: { default: [sonnet] } })).toEqual(
				startedOnChain("review", sonnet, "review", "default"),
			);
		});

		// A key for the role's model (`litprov/lit-router`, or `litprov/*`) is more specific than the role's key, as for
		// every chain a session resolves: its entry serves, not the role's (`openai/gpt-4o`, keyed).
		test.each([
			["yml", "litprov/lit-router", "litprov/lit-router"],
			["yml", "lit-router", "litprov/lit-router"],
			["yml", "lit-router", "litprov/*"],
			["ext", "litprov/lit-router", "litprov/lit-router"],
			["ext", "lit-router", "litprov/lit-router"],
			["ext", "lit-router", "litprov/*"],
		] as const)(
			"%s, review = %s, with a %s key beside review's: that key's entry serves",
			async (source, review, key) => {
				expect(
					await launch({
						source,
						roles: { review },
						chains: { review: [gpt], [key]: [sonnet] },
						keys: ["anthropic", "openai"],
					}),
				).toEqual(startedOnChain("review", sonnet, key));
			},
		);

		// Control: `review: []` is no chain, and `default`'s does not fill it.
		test.each(["yml", "ext"] as const)("%s, review: [] beside default's chain: refused (control)", async source => {
			expect(await launch({ source, chains: { review: [], default: [sonnet] } })).toEqual(refused(source, "review"));
		});

		// A chain whose entries are on a disabled provider (`google`) or have no key (`openai`) serves nothing; the
		// refusal names the chain it tried.
		test.each(["yml", "ext"] as const)(
			"%s, every chain entry disabled or keyless: refused, naming the chain tried",
			async source => {
				expect(
					await launch({
						source,
						chains: { review: ["google/gemini-2.5-flash", gpt] },
						disabled: ["litprov", "google"],
					}),
				).toEqual(refused(source, "review", triedChain("review", ["google/gemini-2.5-flash", gpt])));
			},
		);

		// A chain entry no extension registers: the launch defers, and the refusal after it names the chain it tried.
		test("yml, a chain entry never registered: refused after deferral, naming the chain tried", async () => {
			expect(await launch({ source: "yml", chains: { review: ["extprov/ext-model"] } })).toEqual(
				refused("ext", "review", triedChain("review", ["extprov/ext-model"])),
			);
		});

		// Control: a role that also names an enabled model starts on that model, as before.
		test.each(["yml", "ext"] as const)(
			"%s, review also names an enabled model: starts on it (control)",
			async source => {
				expect(
					await launch({ source, roles: { review: "lit-router,claude-sonnet-4-5" }, chains: { review: [gpt] } }),
				).toEqual({ startModel: sonnet, notice: null, fallbackOf: null, isFallback: false, requests: [sonnet] });
			},
		);

		// A direct pin is no role: its own key does not serve it, and it is refused as before (reported, unchanged).
		test.each(["yml", "ext"] as const)(
			"%s, --model litprov/lit-router with its own key: refused (pin)",
			async source => {
				expect(
					await launch({
						source,
						args: ["--model", "litprov/lit-router"],
						chains: { "litprov/lit-router": [sonnet] },
					}),
				).toEqual(refused(source, "litprov/lit-router"));
			},
		);
	});

	// A task spawn of a role selector reads the role the same way.
	test("a task spawn of @review: starts on the role's chain entry, with the notice", async () => {
		expect(await launch({ source: "ext", spawn: "@review", chains: { review: [sonnet] } })).toEqual(
			startedOnChain("@review", sonnet, "review"),
		);
	});

	test("a task spawn of @review with an empty role chain does not take the default chain", async () => {
		expect(await launch({ source: "ext", spawn: "@review", chains: { review: [], default: [sonnet] } })).toEqual(
			refused("ext", "@review"),
		);
	});

	// `/model`, `/switch` and `/prewalk` resolve a role as startup does. The session starts on `openai/gpt-4o`.
	describe("typed at a live session", () => {
		const typed = (command: string, chains: Record<string, string[]>) =>
			run(
				{ source: "yml", args: ["--model", gpt], chains, keys: ["anthropic", "openai"] },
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
						model: modelOf(session),
						prewalk: prewalk ? `${prewalk.provider}/${prewalk.id}` : null,
						isFallback: session.servingModel?.isFallback === true,
						output,
					};
				},
			).then(result => {
				if (!("model" in result)) throw new Error(JSON.stringify(result));
				return result;
			});
		const notice = served("@review", sonnet, "review");

		test("`/model @review` serves the role's chain entry, marked", async () => {
			expect(await typed("/model @review", { review: [sonnet] })).toEqual({
				model: sonnet,
				prewalk: null,
				isFallback: true,
				output: [notice, `Model set to ${sonnet}.`],
			});
		});

		test("`/switch @review` serves the role's chain entry, marked", async () => {
			expect(await typed("/switch @review", { review: [sonnet] })).toEqual({
				model: sonnet,
				prewalk: null,
				isFallback: true,
				output: [notice, `Session-only model: ${sonnet}.`],
			});
		});

		test("`/prewalk @review` arms the role's chain entry", async () => {
			const { prewalk, output } = await typed("/prewalk @review", { review: [sonnet] });
			expect({ prewalk, first: output[0] }).toEqual({ prewalk: sonnet, first: notice });
		});

		// Controls: with no chain the refusal stands (`/model` and `/switch` word it as an unknown model), and the session
		// keeps its model.
		test.each(["/model", "/switch"])("`%s @review` with no chain: refused (control)", async verb => {
			const { model, isFallback, output } = await typed(`${verb} @review`, {});
			expect({ model, isFallback, output: output.join("\n") }).toEqual({
				model: gpt,
				isFallback: false,
				output: expect.stringContaining("Unknown model: @review"),
			});
		});

		test("`/prewalk @review` with no chain: arms nothing (control)", async () => {
			const { prewalk, output } = await typed("/prewalk @review", {});
			expect({ prewalk, output }).toEqual({ prewalk: null, output: [refusal("@review")] });
		});
	});

	describe("a prewalk target and a plan-yolo hand-off", () => {
		/** What `args` arms as the prewalk target, the selector it asks for again, and the launch's warnings. */
		const armed = (setup: Setup, rearm = false) =>
			run(setup, async ({ session, warnings }) => {
				if (rearm) await session.newSession();
				const state = session.getPrewalkState();
				return {
					armed: state?.target ? `${state.target.provider}/${state.target.id}` : null,
					asksAgainFor: state?.fallbackOf?.selector ?? null,
					warnings,
				};
			}).then(result => {
				if (!("armed" in result)) throw new Error(JSON.stringify(result));
				return result;
			});
		const notice = served("@review", sonnet, "review");
		const prewalkInto = (chains: Record<string, string[]>) =>
			armed({
				source: "yml",
				args: ["--model", gpt, "--prewalk-into", "@review"],
				chains,
				keys: ["anthropic", "openai"],
			});

		test("a prewalk role target defers its extension-only chain entry", async () => {
			expect(
				await armed({
					source: "yml",
					args: ["--model", gpt, "--prewalk-into", "@review"],
					lateExtension: true,
					keys: ["openai", "extprov"],
					chains: { review: ["extprov/ext-model"] },
				}),
			).toEqual({
				armed: "extprov/ext-model",
				asksAgainFor: "@review",
				warnings: [served("@review", "extprov/ext-model", "review")],
			});
		});

		// Control: a role whose only match is another provider's keyless copy (a kilo `openai/<id>` row that the keyed
		// `openai` does not list) is a refused copy, not a disabled provider. Its chain's first entry is registered only
		// by an extension; launch prewalk defers until extensions load, then arms that entry with the refused-copy notice.
		test("a refused-copy prewalk role target defers its extension-only chain entry (control)", async () => {
			const refused = getBundledModels("kilo").find(
				model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
			);
			if (!refused) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
			const result = await armed({
				source: "yml",
				args: ["--model", gpt, "--prewalk-into", "@review"],
				roles: { review: refused.id },
				lateExtension: true,
				keys: ["openai", "extprov"],
				chains: { review: ["extprov/ext-model"] },
			});
			expect(result).toEqual({
				armed: "extprov/ext-model",
				asksAgainFor: "@review",
				warnings: [
					expect.stringMatching(
						/^Model "@review" not started: .* matched but .* has no credentials; served by its retry\.fallbackChains entry/,
					),
				],
			});
			expect(result.warnings[0]).toEndWith("; served by its retry.fallbackChains entry");
		});

		test("`--prewalk-into @review` arms the role's chain entry, with the notice", async () => {
			expect(await prewalkInto({ review: [sonnet] })).toEqual({
				armed: sonnet,
				asksAgainFor: "@review",
				warnings: [notice],
			});
		});

		test("a configured prewalk target `@review` arms the role's chain entry", async () => {
			const { armed: target, asksAgainFor } = await armed(
				{
					source: "yml",
					args: ["--model", gpt],
					chains: { review: [sonnet] },
					keys: ["anthropic", "openai"],
					settings: { "prewalk.into": "@review", "prewalk.enabled": true },
				},
				true,
			);
			expect({ target, asksAgainFor }).toEqual({ target: sonnet, asksAgainFor: "@review" });
		});

		test("`--prewalk-into @review` with no chain: arms nothing (control)", async () => {
			expect(await prewalkInto({})).toEqual({
				armed: null,
				asksAgainFor: null,
				warnings: ['prewalk disabled — provider "litprov" is disabled'],
			});
		});

		/** The plan-yolo hand-off `--plan-yolo --plan-yolo-into <into>` gives, and the launch's warnings. */
		const planYoloInto = (
			chains: Record<string, string[]>,
			into = "@review",
			keys: string[] = ["anthropic", "openai"],
		) =>
			withoutAmbientCredentials(async () => {
				const auth = createInMemoryAuthStorage();
				for (const key of keys) auth.keys.setRuntime(key, "test-key");
				const dir = path.join(tempDir, `plan-yolo-${Snowflake.next()}`);
				fs.mkdirSync(dir, { recursive: true });
				const modelsPath = path.join(dir, "models.yml");
				fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { litprov: provider } }));
				const settings = Settings.isolated({
					modelRoles: { review: "lit-router" },
					"retry.fallbackChains": chains,
					disabledProviders: ["litprov"],
				});
				const registry = new ModelRegistry(auth, modelsPath, {
					fetch: async () => new Response("", { status: 404 }),
					settings,
				});
				const warnings: string[] = [];
				try {
					const options = await buildSessionOptions(
						parseArgs(["--model", sonnet, "--plan-yolo", "--plan-yolo-into", into]),
						[],
						SessionManager.inMemory(),
						registry,
						settings,
						warning => warnings.push(warning),
					);
					const target = options.planYolo?.target;
					return {
						target: target ? `${target.provider}/${target.id}` : null,
						fallbackOf: options.planYolo?.fallbackOf ?? null,
						warnings,
					};
				} catch (error) {
					return { error: error instanceof Error ? error.message : String(error) };
				} finally {
					auth.close();
				}
			});

		test("`--plan-yolo-into @review` hands off to the role's chain entry, as its fallback", async () => {
			expect(await planYoloInto({ review: [sonnet] })).toEqual({
				target: sonnet,
				fallbackOf: { selector: "@review", chainKey: "review", notice },
				warnings: [notice],
			});
		});

		test("`--plan-yolo-into @review` with no chain: refused, naming `@review` (control)", async () => {
			expect(await planYoloInto({})).toEqual({
				error: 'Provider "litprov" is disabled. Remove it from disabledProviders to hand off to "@review".',
			});
		});

		// A list that is not all disabled (gpt-4o keyless, with its own chain) is read as a whole: the whole list names no
		// model, so the launch refuses it, rather than handing off to an entry's chain or deferring.
		test("`--plan-yolo-into openai/gpt-4o,@review`, gpt-4o keyless: refused at launch", async () => {
			expect(
				await planYoloInto({ review: [sonnet], [gpt]: ["anthropic/claude-haiku-4-5"] }, `${gpt},@review`, [
					"anthropic",
				]),
			).toEqual({ error: expect.stringContaining(`Model "${gpt},@review" not found`) });
		});

		// The chain's only entry is registered by an extension: the launch defers the target, as it defers a prewalk
		// target, and the session hands off to that entry once the plan is approved.
		test("`--plan-yolo-into @review` defers its extension-only chain entry, and hands off to it", async () => {
			const outcome = await run(
				{
					source: "yml",
					args: ["--model", gpt, "--plan-yolo", "--plan-yolo-into", "@review"],
					lateExtension: true,
					keys: ["openai", "extprov"],
					chains: { review: ["extprov/ext-model"] },
				},
				async ({ session, warnings }) => {
					mockSchedulerWaitWithClock();
					const mock = createMockModel();
					session.agent.streamFn = (model, context, streamOptions) => {
						mock.push({ content: ["planning"] });
						return mock.stream(model, context, streamOptions);
					};
					await session.prompt("make a plan");
					await session.waitForIdle();
					const planPath = resolveLocalUrlToPath("local://handoff-plan.md", {
						getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
						getSessionId: () => session.sessionManager.getSessionId(),
					});
					await Bun.write(planPath, "# Plan\n\nDo it.\n");
					const handler = session.peekPlanProposalHandler();
					if (handler) await handler("handoff");
					return {
						model: modelOf(session),
						fallbackOf: session.sessionManager.getLastModelChange()?.fallbackOf?.selector ?? null,
						warnings,
					};
				},
			);
			expect(outcome).toEqual({
				model: "extprov/ext-model",
				fallbackOf: "@review",
				warnings: [served("@review", "extprov/ext-model", "review")],
			});
		});
	});

	// The `default` role at startup, with no `--model`, already walks its chain when its model is on a disabled
	// provider; the switch now says so.
	describe("the default role at startup", () => {
		test.each(["yml", "ext"] as const)("%s: walks default's chain, with the notice", async source => {
			expect(
				await launch({
					source,
					args: [],
					roles: { default: "litprov/lit-router" },
					chains: { default: [sonnet] },
				}),
			).toEqual({
				startModel: sonnet,
				notice: served("litprov/lit-router", sonnet, "default"),
				fallbackOf: null,
				isFallback: false,
				requests: [sonnet],
			});
		});

		test.each([
			["yml", "@review"],
			["ext", "@review"],
			["yml", "litprov/lit-router,openai/gpt-4o"],
			["ext", "litprov/lit-router,openai/gpt-4o"],
		] as const)("%s, default = %s: announces the disabled origin", async (source, value) => {
			expect(
				await launch({
					source,
					args: [],
					roles: { default: value, review: "litprov/lit-router" },
					chains: { default: [sonnet] },
					disabled: ["litprov", "openai"],
					keys: ["anthropic", "openai"],
				}),
			).toEqual({
				startModel: sonnet,
				notice: served(value, sonnet, "default"),
				fallbackOf: null,
				isFallback: false,
				requests: [sonnet],
			});
		});

		// Control: with no chain, the keyed provider's default model stands in, as before, with its own notice.
		test.each(["yml", "ext"] as const)(
			"%s, no chain: an available model, with its notice (control)",
			async source => {
				const standIn = `anthropic/${DEFAULT_MODEL_PER_PROVIDER.anthropic}`;
				expect(await launch({ source, args: [], roles: { default: "litprov/lit-router" } })).toEqual({
					startModel: standIn,
					notice: `Default model litprov/lit-router is unavailable (no credentials, or not in enabledModels). Using ${standIn}`,
					fallbackOf: null,
					isFallback: false,
					requests: [standIn],
				});
			},
		);
	});

	// A comma list that names a disabled role: its chain applies only where every entry of the list is on a disabled
	// provider, and then the first such role's chain serves; any other list resolves as it did before.
	// `review` and `plan` name only `litprov/lit-router`; `smol` names gpt-4o, keyed unless a row says otherwise.
	describe("a selector list with a disabled role, on every surface", () => {
		const roles = { review: "litprov/lit-router", smol: gpt, plan: "litprov/lit-router" };
		const chains = { review: [sonnet], plan: [gpt] };
		const defaultKeys = ["anthropic", "openai"];
		type Surface = "launch" | "deferred" | "spawn" | "typed" | "prewalk" | "gateway";
		const surfaces: Surface[] = ["launch", "deferred", "spawn", "typed", "prewalk", "gateway"];

		/** The candidates `omp auth-gateway stdio` tries, in order, for a request naming `selector`. */
		const gatewayCandidates = (selector: string, keys: string[]) =>
			withoutAmbientCredentials(async () => {
				const auth = createInMemoryAuthStorage();
				for (const key of keys) auth.keys.setRuntime(key, "test-key");
				const dir = path.join(tempDir, `gateway-${Snowflake.next()}`);
				fs.mkdirSync(dir, { recursive: true });
				const modelsPath = path.join(dir, "models.yml");
				fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { litprov: provider } }));
				const settings = Settings.isolated({
					modelRoles: roles,
					"retry.fallbackChains": chains,
					disabledProviders: ["litprov"],
				});
				const registry = new ModelRegistry(auth, modelsPath, {
					fetch: async () => new Response("", { status: 404 }),
					settings,
				});
				try {
					return selectorCandidates(selector, settings, registry).map(model => `${model.provider}/${model.id}`);
				} finally {
					auth.close();
				}
			});

		/** What `selector` gives on `surface`. */
		const outcome = (surface: Surface, selector: string, keys = defaultKeys): Promise<unknown> => {
			switch (surface) {
				case "launch":
					return launch({ source: "yml", args: ["--model", selector], roles, chains, keys });
				case "deferred":
					return launch({ source: "ext", args: ["--model", selector], roles, chains, keys });
				case "spawn":
					return launch({ source: "ext", spawn: selector, roles, chains, keys });
				case "typed":
					return run(
						{ source: "yml", args: ["--model", sonnet], roles, chains, keys },
						async ({ session, settings }) => {
							const output: string[] = [];
							await executeAcpBuiltinSlashCommand(`/model ${selector}`, {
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
							return { model: modelOf(session), isFallback: session.servingModel?.isFallback === true, output };
						},
					);
				case "prewalk":
					return run(
						{ source: "yml", args: ["--model", sonnet, "--prewalk-into", selector], roles, chains, keys },
						async ({ session, warnings }) => {
							const target = session.getPrewalkState()?.target;
							return { armed: target ? `${target.provider}/${target.id}` : null, warnings };
						},
					);
				case "gateway":
					return gatewayCandidates(selector, keys);
			}
		};

		/** What a surface gives when `model`, an entry of the list, serves as the model the list asked for. */
		const direct = (surface: Surface, model: string): unknown => {
			switch (surface) {
				case "launch":
				case "deferred":
				case "spawn":
					return { startModel: model, notice: null, fallbackOf: null, isFallback: false, requests: [model] };
				case "typed":
					return { model, isFallback: false, output: [`Model set to ${model}.`] };
				case "prewalk":
					return { armed: model, warnings: [] };
				case "gateway":
					return [model];
			}
		};

		/** What a surface gives when `entry` of `selector`'s chain serves it, with the notice naming `selector`. */
		const onChain = (surface: Surface, selector: string, entry: string, key: string): unknown => {
			const notice = served(selector, entry, key);
			switch (surface) {
				case "launch":
				case "deferred":
				case "spawn":
					return startedOnChain(selector, entry, key);
				case "typed":
					return { model: entry, isFallback: true, output: [notice, `Model set to ${entry}.`] };
				case "prewalk":
					return { armed: entry, warnings: [notice] };
				case "gateway":
					return [entry];
			}
		};

		// smol's gpt-4o is not on a disabled provider, so review's chain does not apply: smol's model serves, except that
		// a spawn reads review's models as absent and takes their chain unmarked.
		test.each(surfaces)("%s: `@review,@smol` serves smol's model, except a spawn's unmarked chain", async surface => {
			expect(await outcome(surface, "@review,@smol")).toEqual(
				surface === "spawn"
					? { startModel: sonnet, notice: null, fallbackOf: null, isFallback: false, requests: [sonnet] }
					: direct(surface, gpt),
			);
		});

		test.each(surfaces)("%s: `@smol,@review` serves smol's model", async surface => {
			expect(await outcome(surface, "@smol,@review")).toEqual(direct(surface, gpt));
		});

		// Control: no entry can serve, so the first disabled role's chain does.
		test.each(surfaces)("%s: `@review,@plan`, both disabled, serves review's chain (control)", async surface => {
			expect(await outcome(surface, "@review,@plan")).toEqual(onChain(surface, "@review", sonnet, "review"));
		});

		// gpt-4o has no key here: an entry not on a disabled provider, so review's chain does not apply. The list starts
		// on gpt-4o, never on review's chain: a session's prompt fails on the missing key, a spawn's walks its own
		// candidates, `/model` reads the list as no model, prewalk stays off, and the gateway tries gpt-4o.
		const startsKeyless = {
			startModel: gpt,
			notice: null,
			fallbackOf: null,
			isFallback: false,
			requests: [],
			error: "No API key found for openai.",
		};
		const keylessFirst: Record<Surface, unknown> = {
			launch: startsKeyless,
			deferred: startsKeyless,
			spawn: { startModel: gpt, notice: null, fallbackOf: null, isFallback: false, requests: [sonnet] },
			typed: {
				model: sonnet,
				isFallback: false,
				output: [
					"Unknown model: openai/gpt-4o,@review. Use ACP `session/setModel` for picker-driven selection or list available models with /model.",
				],
			},
			prewalk: { armed: null, warnings: ["prewalk disabled — no API key for openai/gpt-4o"] },
			gateway: [gpt],
		};
		test.each(surfaces)("%s: `openai/gpt-4o,@review`, gpt-4o keyless, resolves as before", async surface => {
			expect(await outcome(surface, "openai/gpt-4o,@review", ["anthropic"])).toEqual(keylessFirst[surface]);
		});

		/** Types `command` at a live session started on `start`, then gives `after` the session and the output. */
		const typedAt = <T>(
			start: string,
			command: string,
			setup: Partial<Setup>,
			after: (started: Started, output: string[]) => Promise<T>,
		) =>
			run({ source: "yml", args: ["--model", start], roles, chains, keys: defaultKeys, ...setup }, async started => {
				const output: string[] = [];
				await executeAcpBuiltinSlashCommand(command, {
					session: started.session,
					sessionManager: started.session.sessionManager,
					settings: started.settings,
					cwd: tempDir,
					output: (text: string) => {
						output.push(text);
					},
					refreshCommands: () => {},
					reloadPlugins: async () => {},
				});
				return after(started, output);
			});

		// A typed list with no disabled entry is read as a whole: that names no model, so the session keeps its model.
		test.each(["/model", "/switch"])(
			"`%s openai/gpt-4o,anthropic/claude-sonnet-4-5`: unknown model, and the session keeps its own",
			async verb => {
				const selector = `${gpt},${sonnet}`;
				const outcome = await typedAt(sonnet, `${verb} ${selector}`, {}, async ({ session }, output) => ({
					model: modelOf(session),
					output: output.join("\n"),
				}));
				expect(outcome).toEqual({ model: sonnet, output: expect.stringContaining(`Unknown model: ${selector}`) });
			},
		);

		// A typed list whose disabled role is not its only entry keeps the whole list as the selector its fallback serves:
		// once litprov is enabled again, the next prompt asks for the whole list, and reaches litprov.
		test("`/model @review,google/gemini-2.5-flash`, Google keyless: the fallback records the whole list", async () => {
			const outcome = await typedAt(
				gpt,
				"/model @review,google/gemini-2.5-flash",
				{
					keys: ["anthropic", "openai", "litprov"],
					chains: { review: [gpt], "google/gemini-2.5-flash": [sonnet] },
				},
				async ({ session, settings }) => {
					const selector = session.sessionManager.getLastModelChange()?.fallbackOf?.selector ?? null;
					cfgDisabledProviders.override(settings, []);
					mockSchedulerWaitWithClock();
					const requests: string[] = [];
					const mock = createMockModel();
					session.agent.streamFn = (model, context, streamOptions) => {
						requests.push(`${model.provider}/${model.id}`);
						mock.push({ content: ["ok"] });
						return mock.stream(model, context, streamOptions);
					};
					await session.prompt("hi");
					await session.waitForIdle();
					return { selector, firstRequest: requests[0] ?? null };
				},
			);
			expect(outcome).toEqual({ selector: "@review,google/gemini-2.5-flash", firstRequest: "litprov/lit-router" });
		});

		// `red` and `blue` are roles on the disabled litprov, and `mux/red,blue` is an enabled, keyed model whose id is the
		// whole selector: that direct match wins before the selector is split.
		const literal = {
			roles: { red: "litprov/lit-router", blue: "litprov/lit-router" },
			chains: { red: [gpt], blue: [sonnet] },
			keys: ["anthropic", "openai", "mux"],
			mux: ["red,blue"],
		};
		test.each(["/model", "/switch"])("`%s red,blue`, with a keyed model `mux/red,blue`: selects it", async verb => {
			const outcome = await typedAt(sonnet, `${verb} red,blue`, literal, async ({ session }) => ({
				model: modelOf(session),
				fallbackOf: session.sessionManager.getLastModelChange()?.fallbackOf ?? null,
			}));
			expect(outcome).toEqual({ model: "mux/red,blue", fallbackOf: null });
		});

		// Control: with no such model, `red,blue` is two disabled roles, so red's chain serves.
		test("`/model red,blue` with no literal model: red's chain serves (control)", async () => {
			const { mux: _mux, ...noLiteral } = literal;
			const outcome = await typedAt(
				sonnet,
				"/model red,blue",
				{ ...noLiteral, keys: ["anthropic", "openai"] },
				async ({ session }) => ({
					model: modelOf(session),
					selector: session.sessionManager.getLastModelChange()?.fallbackOf?.selector ?? null,
				}),
			);
			expect(outcome).toEqual({ model: gpt, selector: "red" });
		});

		/** The plan-yolo options a launch built: its target and the selector it serves as a fallback of. */
		const planYoloOptions = (setup: Partial<Setup>, into: string) =>
			withoutAmbientCredentials(async () => {
				const auth = createInMemoryAuthStorage();
				for (const key of setup.keys ?? defaultKeys) auth.keys.setRuntime(key, "test-key");
				const dir = path.join(tempDir, `plan-yolo-${Snowflake.next()}`);
				fs.mkdirSync(dir, { recursive: true });
				const modelsPath = path.join(dir, "models.yml");
				const mux = setup.mux && {
					...provider,
					apiKey: MUX_KEY,
					models: setup.mux.map(id => ({ ...provider.models[0], id, name: id })),
				};
				fs.writeFileSync(
					modelsPath,
					Bun.YAML.stringify({ providers: { litprov: provider, ...(mux ? { mux } : {}) } }),
				);
				const settings = Settings.isolated({
					modelRoles: setup.roles ?? roles,
					"retry.fallbackChains": setup.chains ?? chains,
					disabledProviders: setup.disabled ?? ["litprov"],
				});
				const registry = new ModelRegistry(auth, modelsPath, {
					fetch: async () => new Response("", { status: 404 }),
					settings,
				});
				try {
					const options = await buildSessionOptions(
						parseArgs(["--model", setup.args?.[1] ?? sonnet, "--plan-yolo", "--plan-yolo-into", into]),
						[],
						SessionManager.inMemory(),
						registry,
						settings,
						() => {},
					);
					const target = options.planYolo?.target;
					return {
						target: target ? `${target.provider}/${target.id}` : null,
						selector: options.planYolo?.fallbackOf?.selector ?? null,
					};
				} catch (error) {
					return { error: error instanceof Error ? error.message : String(error) };
				} finally {
					auth.close();
				}
			});

		test("`--plan-yolo-into red,blue`, with a keyed model `mux/red,blue`: hands off to it", async () => {
			expect(await planYoloOptions(literal, "red,blue")).toEqual({ target: "mux/red,blue", selector: null });
		});

		// A list that is not all disabled, where no entry names a model to start on: `review` names keyless gemini, whose
		// chain serves `mux/multi-start`, and `smol` names the disabled litprov, with anthropic disabled though keyed.
		// Plan-yolo hands off to that chain's entry, as `/model`, `/switch` and prewalk serve it, rather than refusing
		// and naming anthropic, a provider the list does not use.
		const mixed = {
			roles: { review: "google/gemini-2.5-flash", smol: "litprov/lit-router" },
			chains: { "google/gemini-2.5-flash": ["mux/multi-start"] },
			keys: ["anthropic", "mux"],
			mux: ["multi-start"],
			disabled: ["anthropic", "litprov"],
			args: ["--model", "mux/multi-start"],
		};
		test("`--plan-yolo-into @review,@smol` hands off to review's chain entry, as `/model` does", async () => {
			const typed = await typedAt("mux/multi-start", "/model @review,@smol", mixed, async ({ session }) => ({
				target: modelOf(session),
				selector: session.sessionManager.getLastModelChange()?.fallbackOf?.selector ?? null,
			}));
			const handOff = await planYoloOptions(mixed, "@review,@smol");
			expect({ handOff, typed }).toEqual({
				handOff: { target: "mux/multi-start", selector: "@review,@smol" },
				typed: { target: "mux/multi-start", selector: "@review,@smol" },
			});
		});
	});
});
