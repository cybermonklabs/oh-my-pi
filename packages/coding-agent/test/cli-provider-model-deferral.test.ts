import { afterAll, afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as fs from "node:fs";
import * as os from "node:os";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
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
