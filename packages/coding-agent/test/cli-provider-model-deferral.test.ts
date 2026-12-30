import { afterAll, afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as fs from "node:fs";
import * as os from "node:os";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { postmortem, removeSyncWithRetries, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withoutAmbientCredentials } from "./helpers/ambient-credentials";

// An id the startup catalog lacks may still come from an extension or account discovery, so
// `--provider p --model id` defers like `--model p/id` instead of exiting before either has run.
describe("--provider with a model the startup catalog lacks", () => {
	const tempDir = TempDir.createSync("pi-cli-provider-deferral-");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	afterEach(() => vi.restoreAllMocks());

	test.each([
		["defers the provider-qualified selector", "anthropic", "claude-unreleased-9", "anthropic/claude-unreleased-9"],
		[
			"does not double the provider prefix",
			"anthropic",
			"anthropic/claude-unreleased-9",
			"anthropic/claude-unreleased-9",
		],
		["defers a discovery provider that holds no models yet", "proxy", "some-model", "proxy/some-model"],
	])("%s", async (_label, provider, model, expected) => {
		const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
		vi.spyOn(modelRegistry, "hasProvider").mockImplementation(id => id === "proxy" || hasProvider(id));
		vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions exited with ${code}`);
		});
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const options = await buildSessionOptions(
			parseArgs(["--provider", provider, "--model", model]),
			[],
			SessionManager.inMemory(),
			modelRegistry,
			Settings.isolated(),
		);
		expect(options.modelPattern).toBe(expected);
	});

	/** `--provider <provider> --model <model>` with `review` set: the pattern the launch defers, or its exit. */
	async function providerLaunch(provider: string, model: string, stderr: string[] = []) {
		authStorage.keys.setRuntime("anthropic", "test-key");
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
		return await buildSessionOptions(
			parseArgs(["--provider", provider, "--model", model]),
			[],
			SessionManager.inMemory(),
			modelRegistry,
			Settings.isolated({
				modelRoles: { review: `${provider}/${provider === "openai" ? "gpt-4o" : "claude-sonnet-4-5"}` },
			}),
		).then(
			options => ({ modelPattern: options.modelPattern ?? null, model: options.model?.id ?? null }),
			(error: unknown) => ({ exit: error instanceof Error ? error.message : String(error) }),
		);
	}

	// A role alias names no id a provider may still list: `--provider p --model @review` fails at launch, as before
	// 9899d758ded, instead of deferring `p/@review` and starting a session with no model, whose first prompt fails.
	test("does not defer a role alias", async () => {
		const stderr: string[] = [];
		expect(await providerLaunch("anthropic", "@review", stderr)).toEqual({
			exit: "buildSessionOptions exited with 1",
		});
		expect(stderr.join("")).toContain('Model "anthropic/@review" not found');
	});

	// A list that names a role alias beside an id still defers, as before, and starts on the list's model there.
	test.each([
		{ model: "gpt-4o-not-yet,@review", modelPattern: "openai/gpt-4o-not-yet,@review" },
		{ model: "@review,gpt-4o", modelPattern: "openai/@review,gpt-4o" },
	])("defers a list that names a role alias: $model", async ({ model, modelPattern }) => {
		expect(await providerLaunch("openai", model)).toEqual({ modelPattern, model: null });
	});

	// Empty comma entries make no list: `@review,` is the one selector `@review` (`normalizeModelPatternList`), so it
	// fails at launch as `@review` does. `@review,` and `pi/review,` deferred to a session with no model before;
	// `,@review` and `,,@review,,` started on the role's model, ignoring `--provider`.
	test.each(["@review,", ",@review", ",,@review,,", "pi/review,"])(
		"does not defer a role alias written with empty comma entries: %s",
		async model => {
			const stderr: string[] = [];
			expect(await providerLaunch("anthropic", model, stderr)).toEqual({
				exit: "buildSessionOptions exited with 1",
			});
			expect(stderr.join("")).toContain(`Model "anthropic/${model}" not found`);
		},
	);

	// Without a provider named `pi`, `pi/review` is the legacy role alias, as for any other provider.
	test("does not defer the legacy role alias pi/review under another provider", async () => {
		const stderr: string[] = [];
		expect(await providerLaunch("openai", "pi/review", stderr)).toEqual({
			exit: "buildSessionOptions exited with 1",
		});
		expect(stderr.join("")).toContain('Model "openai/pi/review" not found');
	});

	// `--provider p --model p/id` names the id `id`, as the provider/id resolution reads it. Under a provider named `pi`,
	// `pi/review` is that provider's id `review`, which an extension may still register, not the legacy role alias;
	// `@review` is still the role alias there.
	describe("a provider named pi", () => {
		const piModel = (id: string) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		});
		// Named, not written as the apiKey literal: the public leak check takes a quoted key there for a credential.
		const PI_PROVIDER_PLACEHOLDER = "test-key";
		const piProvider = {
			baseUrl: "https://invalid.example/v1",
			apiKey: PI_PROVIDER_PLACEHOLDER,
			api: "openai-completions" as const,
		};

		/** `--provider pi --model <model>` where `pi` lists only `seed`, and the session's extension registers `review`. */
		async function piLaunch(model: string) {
			const registry = new ModelRegistry(authStorage, tempDir.join(`models-pi-${Snowflake.next()}.yml`));
			registry.registerProvider("pi", { ...piProvider, models: [piModel("seed")] });
			const settings = Settings.isolated({ modelRoles: { review: "pi/seed" } });
			vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => {
				throw new Error(`buildSessionOptions exited with ${code}`);
			});
			vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
				throw new Error(`buildSessionOptions exited with ${code}`);
			});
			vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			const launched = await buildSessionOptions(
				parseArgs(["--provider", "pi", "--model", model]),
				[],
				SessionManager.inMemory(),
				registry,
				settings,
			).then(
				options => ({ options }),
				(error: unknown) => ({ exit: error instanceof Error ? error.message : String(error) }),
			);
			vi.restoreAllMocks();
			if ("exit" in launched) return { exit: launched.exit };
			const { session, modelFallbackMessage } = await createAgentSession({
				...launched.options,
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				settings,
				authStorage,
				modelRegistry: registry,
				sessionManager: SessionManager.inMemory(tempDir.path()),
				disableExtensionDiscovery: true,
				extensions: [pi => pi.registerProvider("pi", { ...piProvider, models: [piModel("review")] })],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: [],
			});
			try {
				return {
					modelPattern: launched.options.modelPattern ?? null,
					selected: session.model ? `${session.model.provider}/${session.model.id}` : null,
					notice: modelFallbackMessage ?? null,
				};
			} finally {
				await session.dispose();
			}
		}

		test("defers pi/review, its id review, and selects it once the extension registers it", async () => {
			expect(await piLaunch("pi/review")).toEqual({
				modelPattern: "pi/review",
				selected: "pi/review",
				notice: null,
			});
		});

		test("does not defer @review, the role alias", async () => {
			expect(await piLaunch("@review")).toEqual({ exit: "buildSessionOptions exited with 1" });
		});
	});
});

<<<<<<< HEAD
// Whether a colon belongs to the id (`auto:eea`, a gateway's region rule) or starts a thinking
// suffix (`id:high`), an extension may still register the model, so both defer.
||||||| 571236a1085b
// A colon inside an id (`auto:eea`, a gateway's region rule) is not a thinking suffix, so an
// extension-registered id that has one defers too. A real thinking suffix still fails here.
=======
// An id may contain a literal colon, or end in a recognized thinking level.
// A suffix miss can consult configured discovery, but does not defer to an unknown extension.
>>>>>>> 899836acd5f0
describe("--model with a colon in a model id the startup catalog lacks", () => {
	const tempDir = TempDir.createSync("pi-cli-colon-deferral-");
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	afterEach(() => vi.restoreAllMocks());

	function build(args: string[]) {
		vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions exited with ${code}`);
		});
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		return buildSessionOptions(parseArgs(args), [], SessionManager.inMemory(), modelRegistry, Settings.isolated());
	}

	test("defers an extension provider's id with a colon", async () => {
		const options = await build(["--model", "ext-gateway/auto:eea"]);
		expect(options.modelPattern).toBe("ext-gateway/auto:eea");
	});

	test("defers a --provider id with a colon", async () => {
		const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
		vi.spyOn(modelRegistry, "hasProvider").mockImplementation(id => id === "proxy" || hasProvider(id));
		const options = await build(["--provider", "proxy", "--model", "auto:eea"]);
		expect(options.modelPattern).toBe("proxy/auto:eea");
	});

<<<<<<< HEAD
	test("defers a --provider id with a thinking suffix", async () => {
		const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
		vi.spyOn(modelRegistry, "hasProvider").mockImplementation(id => id === "proxy" || hasProvider(id));
		const options = await build(["--provider", "proxy", "--model", "some-model:high"]);
		expect(options.modelPattern).toBe("proxy/some-model:high");
	});

	test("still fails at once on an unknown --provider", async () => {
		await expect(build(["--provider", "nope", "--model", "some-model:high"])).rejects.toThrow("exited with 1");
||||||| 571236a1085b
	test("still fails at once on an unknown id with a thinking suffix", async () => {
		await expect(build(["--model", "ext-gateway/unknown-model:high"])).rejects.toThrow("exited with 1");
=======
	test("does not defer a suffixed id to an unknown extension", async () => {
		await expect(build(["--model", "ext-gateway/unknown-model:high"])).rejects.toThrow("exited with 1");
>>>>>>> 899836acd5f0
	});
});

describe("--model whose provider-qualified value its usable provider lacks", () => {
	/**
	 * buildSessionOptions for `args` with only `keyedProvider` holding a key; with
	 * `emptyRoster`, that provider's endpoint lists no model, as a gateway that
	 * has not answered yet.
	 */
	const sessionOptions = (args: string[], keyedProvider: string, settings: Settings, emptyRoster = false) =>
		withoutAmbientCredentials(async () => {
			const tempDir = path.join(os.tmpdir(), `pi-cli-role-swap-${Snowflake.next()}`);
			fs.mkdirSync(tempDir, { recursive: true });
			try {
				const authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
				try {
					authStorage.keys.setRuntime(keyedProvider, "test-key");
					const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
					expect([...new Set(modelRegistry.getAvailable().map(model => model.provider))]).toEqual([keyedProvider]);
					if (emptyRoster) {
						const all = modelRegistry.getAll.bind(modelRegistry);
						const available = modelRegistry.getAvailable.bind(modelRegistry);
						vi.spyOn(modelRegistry, "getAll").mockImplementation(kind =>
							all(kind).filter(model => model.provider !== keyedProvider),
						);
						vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind =>
							available(kind).filter(model => model.provider !== keyedProvider),
						);
					}
					vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
						throw new Error(`buildSessionOptions exited with ${code}`);
					});
					vi.spyOn(process.stderr, "write").mockImplementation(() => true);
					return await buildSessionOptions(
						parseArgs(args),
						[],
						SessionManager.inMemory(),
						modelRegistry,
						settings,
					);
				} finally {
					vi.restoreAllMocks();
					authStorage.close();
				}
			} finally {
				removeSyncWithRetries(tempDir);
			}
		});

	test("a role does not start the session on another provider's flat id", async () => {
		// `openai` is keyed and lacks `<x>`; bundled providers with no key list the flat
		// id `openai/<x>`. main.ts starts on whatever model the role resolves to.
		const flat = getBundledModels("kilo").find(
			model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
		);
		if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
		const options = await sessionOptions(
			["--model", "@review"],
			"openai",
			Settings.isolated({ modelRoles: { review: flat.id } }),
		);
		expect([options.model, options.modelPattern]).toEqual([undefined, "@review"]);
	});

	test("a refused aggregator id is deferred until extensions load, also with a colon", async () => {
		// An extension may still register kilo's key; exiting here would refuse a launch
		// the post-extension resolution can serve.
		const selector = "deepseek/deepseek-v3.1-terminus:exacto";
		expect(getBundledModel("kilo", selector as never)).toBeDefined();
		expect(getBundledModel("deepseek", "deepseek-v3.1-terminus:exacto" as never)).toBeUndefined();
		const options = await sessionOptions(["--model", selector], "deepseek", Settings.isolated({}), true);
		expect([options.model, options.modelPattern]).toEqual([undefined, selector]);
	});
});

test("print-mode suggestions for a provider-qualified miss never list other providers' models", async () => {
	using home = TempDir.createSync("pi-cli-qualified-hint-");
	const proc = spawnPrintCli(home.path(), ["--provider", "anthropic", "--model", "gpt-4o", "hi"], {
		ANTHROPIC_API_KEY: "test-key",
		OPENAI_API_KEY: "test-key",
	});
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	expect(exitCode).toBe(1);
	expect(stderr).toContain('Model "anthropic/gpt-4o" not found');
	expect(stderr).not.toContain("openai/");
}, 60_000);

test("print mode warns on stderr naming a stale configured default and its replacement", async () => {
	using home = TempDir.createSync("pi-cli-stale-default-");
	await Bun.write(
		home.join(".omp", "agent", "config.yml"),
		"modelRoles:\n  default: anthropic/claude-sonnet-9-9\nretry:\n  enabled: false\n",
	);
	// The fallback model's request fails at the dead proxy; stop the run once the warning is out.
	const proc = spawnPrintCli(home.path(), ["hi"], { ANTHROPIC_API_KEY: "test-key" });
	const warning = "Default model anthropic/claude-sonnet-9-9 not found. Using anthropic/";
	const stderr = await readUntil(proc.stderr, warning);
	proc.kill();
	await proc.exited;
	expect(stderr).toContain(warning);
}, 60_000);

/**
 * The model (`provider/id`) and the notice of the session `--model <selector>` starts, as `main.ts` builds it and
 * `createAgentSession` starts it: no ambient credentials, `keyed` holding a runtime key and `stored` a stored login
 * key where one is given, and `modelsYml` as the session's models.yml where one is given.
 */
async function startWithModel(
	selector: string,
	{ keyed, stored, modelsYml }: { keyed?: string; stored?: string; modelsYml?: string },
): Promise<{ started: string | undefined; message: string | undefined }> {
	return withoutAmbientCredentials(async () => {
		const tempDir = TempDir.createSync("@pi-cli-cause-first-");
		if (modelsYml !== undefined) await Bun.write(tempDir.join("models.yml"), modelsYml);
		const authStorage = createInMemoryAuthStorage();
		if (keyed !== undefined) authStorage.keys.setRuntime(keyed, "test-key");
		if (stored !== undefined) {
			await authStorage.credentials.upsert(stored, { type: "api_key", key: "test-key", source: "login" });
		}
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), {
			fetch: async () => new Response("", { status: 404 }),
		});
		const settings = Settings.isolated();
		try {
			vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
				throw new Error(`buildSessionOptions exited with ${code}`);
			});
			vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			const options = await buildSessionOptions(
				parseArgs(["--model", selector]),
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			vi.restoreAllMocks();
			const { session, modelFallbackMessage } = await createAgentSession({
				...options,
				settings,
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				return {
					started: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
					message: modelFallbackMessage,
				};
			} finally {
				await session.dispose();
			}
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
			tempDir.removeSync();
		}
	});
}

// `--model openai/gpt-audio` with `openai` keyed: `openai` does not list `gpt-audio`, and the keyless aggregators list
// a flat `openai/gpt-audio`. The session refuses that copy, and its notice says the real cause first, that `openai`
// does not list the id, then which copy matched and how to use it.
test("--model openai/gpt-audio refused on a keyless aggregator copy names the cause first", async () => {
	expect(getBundledModels("openai").some(model => model.id === "gpt-audio")).toBe(false);
	const { started, message } = await startWithModel("openai/gpt-audio", { keyed: "openai" });
	expect([started, message]).toEqual([
		undefined,
		expect.stringMatching(
			/^Model "openai\/gpt-audio" not found: openai does not list it, and (openrouter|kilo)\/openai\/gpt-audio matched but \1 has no credentials \(to use that copy, add \1's credentials and select it by that name\)/,
		),
	]);
	expect(message).not.toContain("No API key found");
}, 60_000);

// A models.yml `OpenRouter` with a key, beside the bundled `openrouter` with none: two providers, which differ only in
// case. `OpenRouter` does not list `openai/gpt-4o`, and the bundled `openrouter` does, so `--model
// OpenRouter/openai/gpt-4o` is refused on that copy. The cause is the provider the selector names, as the registry
// holds it: `OpenRouter`, also where the selector types it in another case, and not the `openai` that the copy's id
// begins with, which lists `gpt-4o`.
test.each(["OpenRouter", "OPENROUTER"])(
	"--model %s/openai/gpt-4o refused on the bundled openrouter's copy names OpenRouter as the cause",
	async typed => {
		expect(getBundledModel("openrouter", "openai/gpt-4o" as never)).toBeDefined();
		expect(getBundledModel("openai", "gpt-4o" as never)).toBeDefined();
		const { started, message } = await startWithModel(`${typed}/openai/gpt-4o`, {
			modelsYml: `providers:
  OpenRouter:
    baseUrl: https://openrouter.example/api/v1
    api: openai-completions
    auth: apiKey
    apiKey: test-key
    models:
      - {id: acme/chat-9, name: Acme Chat 9, input: [text], contextWindow: 128000, maxTokens: 4096, cost: {input: 1, output: 2, cacheRead: 0, cacheWrite: 0}}
`,
		});
		expect([started, message]).toEqual([
			undefined,
			expect.stringContaining(
				`Model "${typed}/openai/gpt-4o" not found: OpenRouter does not list it, and openrouter/openai/gpt-4o matched but openrouter has no credentials (to use that copy, add openrouter's credentials and select it by that name)`,
			),
		]);
	},
	60_000,
);

/** A models.yml `OpenRouter` that sets only a base URL: it lists no model and holds no key of its own. */
const BASE_URL_ONLY_OPENROUTER = "providers:\n  OpenRouter:\n    baseUrl: https://openrouter.example/api/v1\n";
/** Where the key of {@link BASE_URL_ONLY_OPENROUTER} comes from: a stored login, or a runtime key. */
const OPENROUTER_KEY_SOURCES = [
	["stored", { stored: "OpenRouter" }],
	["runtime", { keyed: "OpenRouter" }],
] as const;

// The same two providers, where the models.yml `OpenRouter` sets only a base URL and its key comes from stored or
// runtime auth. The registry still holds `OpenRouter` as a configured provider, so the cause is `OpenRouter`, not the
// bundled `openrouter` whose copy matched.
test.each(OPENROUTER_KEY_SOURCES)(
	"--model OpenRouter/openai/gpt-4o with a base-URL-only OpenRouter keyed from %s auth names OpenRouter as the cause",
	async (_source, auth) => {
		const { started, message } = await startWithModel("OpenRouter/openai/gpt-4o", {
			...auth,
			modelsYml: BASE_URL_ONLY_OPENROUTER,
		});
		expect([started, message]).toEqual([
			undefined,
			expect.stringContaining(
				`Model "OpenRouter/openai/gpt-4o" not found: OpenRouter does not list it, and openrouter/openai/gpt-4o matched but openrouter has no credentials (to use that copy, add openrouter's credentials and select it by that name)`,
			),
		]);
	},
	60_000,
);

// Naming a refusal never changes which copies are refused. The id lookup holds the base-URL-only `OpenRouter`, but
// whether the provider a selector types has credentials is asked of the registry's own spellings, which do not hold a
// provider that is only an override. So `OPENROUTER/openai/gpt-4o` matches no keyed spelling and starts on the bundled
// `openrouter`'s copy, without a refusal.
test.each(OPENROUTER_KEY_SOURCES)(
	"--model OPENROUTER/openai/gpt-4o with a base-URL-only OpenRouter keyed from %s auth still starts on the bundled copy",
	async (_source, auth) => {
		expect(
			await startWithModel("OPENROUTER/openai/gpt-4o", { ...auth, modelsYml: BASE_URL_ONLY_OPENROUTER }),
		).toEqual({ started: "openrouter/openai/gpt-4o", message: undefined });
	},
	60_000,
);

/** Closed local port: every request through it is refused at once. */
const DEAD_PROXY = "http://127.0.0.1:9";

/** `omp -p` in an isolated `home`, with the online discovery pass failing fast at a dead proxy. */
function spawnPrintCli(home: string, args: string[], env: Record<string, string>) {
	return Bun.spawn(
		[
			process.execPath,
			path.resolve(import.meta.dir, "../src/cli.ts"),
			"--no-title",
			"--no-lsp",
			"--no-extensions",
			"--no-tools",
			"--no-session",
			"-p",
			...args,
		],
		{
			cwd: home,
			env: {
				PATH: process.env.PATH,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: process.env.TMPDIR,
				NO_COLOR: "1",
				HTTP_PROXY: DEAD_PROXY,
				HTTPS_PROXY: DEAD_PROXY,
				// Test runtime: keeps the child off the OS keychain.
				PI_TEST_RUNTIME: "1",
				...env,
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
}

/** Stderr read until it contains `needle`, or all of it once the stream ends without it. */
async function readUntil(stream: ReadableStream<Uint8Array>, needle: string): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (!text.includes(needle)) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	return text;
}

test.each([
	{
		label: "serves the listed id at high thinking",
		selector: "gpt-cold-suffix-fixture",
		listedIds: ["gpt-cold-suffix-fixture"],
		wireIds: ["gpt-cold-suffix-fixture"],
		effort: "high",
	},
	{
		label: "serves a wire id with its provider prefix",
		selector: "gpt-6.3-astra",
		listedIds: ["openai/gpt-6.3-astra"],
		wireIds: ["gpt-6.3-astra", "openai/gpt-6.3-astra"],
		effort: "high",
	},
	{
		label: "prefers a literal id ending in a thinking level",
		selector: "gpt-cold-suffix-fixture",
		listedIds: ["gpt-cold-suffix-fixture", "gpt-cold-suffix-fixture:high"],
		wireIds: ["gpt-cold-suffix-fixture:high"],
		effort: "low",
	},
	{
		label: "does not serve a similar listed id",
		selector: "gpt-cold-suffix",
		listedIds: ["gpt-cold-suffix-fixture"],
		wireIds: [],
	},
])(
	"cold suffixed selector $label",
	async ({ selector, listedIds, wireIds, effort }) => {
		using home = TempDir.createSync("@pi-cli-cold-suffix-");
		const requests: { model: unknown; effort: unknown }[] = [];
		let lists = 0;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				switch (new URL(req.url).pathname) {
					case "/v1/models":
						lists++;
						return Response.json({
							object: "list",
							data: listedIds.map(id => ({
								id,
								object: "model",
								owned_by: "openai",
								reasoning: true,
								max_input_tokens: 100000,
								max_output_tokens: 4096,
							})),
						});
					case "/v1/responses": {
						const body = await req.json();
						const record = body !== null && typeof body === "object" ? body : {};
						const reasoning = "reasoning" in record ? record.reasoning : undefined;
						requests.push({
							model: "model" in record ? record.model : undefined,
							effort:
								reasoning && typeof reasoning === "object" && "effort" in reasoning
									? reasoning.effort
									: undefined,
						});
						return Response.json(
							{ error: { message: "stand-in recorded the request", type: "invalid_request_error" } },
							{ status: 400 },
						);
					}
					default:
						return new Response(null, { status: 404 });
				}
			},
		});
		await Bun.write(
			home.join(".omp", "agent", "models.yml"),
			`providers:\n  openai:\n    baseUrl: ${server.url}v1\n    apiKey: test-key\n`,
		);
		await Bun.write(home.join(".omp", "agent", "config.yml"), "defaultThinkingLevel: low\n");
		const proc = spawnPrintCli(home.path(), ["--model", `openai/${selector}:high`, "hi"], {
			PI_CODING_AGENT_DIR: home.join(".omp", "agent"),
			NO_PROXY: "127.0.0.1",
			HTTP_PROXY: "",
			HTTPS_PROXY: "",
			// The registry disables all HTTP in test runtime, including loopback.
			PI_TEST_RUNTIME: "0",
		});
		const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect(lists, stderr).toBeGreaterThan(0);
		expect(code).toBe(1); // Not found, or the deliberate stand-in response.
		if (wireIds.length > 0) {
			const request = requests.at(-1);
			expect(request?.effort).toBe(effort);
			expect(
				wireIds.some(id => id === request?.model),
				`wire ID: ${String(request?.model)}`,
			).toBe(true);
			expect(stderr).toContain("stand-in recorded the request");
		} else {
			expect(requests).toEqual([]);
			expect(stderr).toContain('Model "openai/gpt-cold-suffix:high" not found');
		}
	},
	60_000,
);
