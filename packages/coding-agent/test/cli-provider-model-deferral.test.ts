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
	const tempDir = TempDir.createSync("@pi-cli-provider-deferral-");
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

// A colon inside an id (`auto:eea`, a gateway's region rule) is not a thinking suffix, so an
// extension-registered id that has one defers too. A real thinking suffix still fails here.
describe("--model with a colon in a model id the startup catalog lacks", () => {
	const tempDir = TempDir.createSync("@pi-cli-colon-deferral-");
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

	test("still fails at once on an unknown id with a thinking suffix", async () => {
		await expect(build(["--model", "ext-gateway/unknown-model:high"])).rejects.toThrow("exited with 1");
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
	using home = TempDir.createSync("@pi-cli-qualified-hint-");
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
	using home = TempDir.createSync("@pi-cli-stale-default-");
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
