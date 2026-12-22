import { afterAll, afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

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

// An id may contain a literal colon, or end in a recognized thinking level.
// A suffix miss can consult configured discovery, but does not defer to an unknown extension.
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

	test("does not defer a suffixed id to an unknown extension", async () => {
		await expect(build(["--model", "ext-gateway/unknown-model:high"])).rejects.toThrow("exited with 1");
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
