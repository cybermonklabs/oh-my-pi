import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { embedQuery } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { type EmbeddingRequestFailure, withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { ModelRegistry } from "../src/config/model-registry";
import { bindEffects } from "../src/config/registry";
import { Settings } from "../src/config/settings";
import { daemonClient } from "../src/daemon/client";
import { daemonDisabled, daemonOffMessage, setDaemonEnabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";
import { cfgDaemonEnabled } from "../src/daemon/settings";
import { loadMnemopiCore } from "../src/mnemopi/module";
import { textPredictionBackend } from "../src/predict/client";
import { AgentSession, type AgentSessionEvent } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { tinyTitleClient } from "../src/tiny/title-client";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

/** Set each `process.env` key to its value (delete it when undefined) until disposed. */
function environment(overrides: Record<string, string | undefined>): Disposable {
	const saved = Object.keys(overrides).map(key => [key, process.env[key]] as const);
	const apply = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	for (const [key, value] of Object.entries(overrides)) apply(key, value);
	return {
		[Symbol.dispose]: () => {
			for (const [key, value] of saved) apply(key, value);
		},
	};
}

const inherited = process.env[DAEMON_ENABLED_ENV];

afterEach(() => {
	vi.restoreAllMocks();
	if (inherited === undefined) delete process.env[DAEMON_ENABLED_ENV];
	else process.env[DAEMON_ENABLED_ENV] = inherited;
});

test("turning daemon.enabled off in a running process takes effect at the next start", () => {
	delete process.env[DAEMON_ENABLED_ENV];
	const settings = Settings.isolated();
	const release = bindEffects(settings);
	try {
		expect(daemonDisabled()).toBe(false);
		cfgDaemonEnabled.override(settings, false);
		expect(process.env[DAEMON_ENABLED_ENV]).toBeUndefined();
		expect(daemonDisabled()).toBe(false);
	} finally {
		release();
	}
});

test("text prediction gives the off reason to its caller once, and no ghost text", async () => {
	process.env[DAEMON_ENABLED_ENV] = "off";
	const reasons: string[] = [];
	const backend = textPredictionBackend("ngram", reason => reasons.push(reason));
	expect(await backend.complete("git ", "st")).toBeNull();
	expect(await backend.complete("git ", "sta")).toBeNull();
	expect(reasons).toEqual([daemonOffMessage("Text prediction")]);
});

test("a session whose titles use a local tiny model says once that the daemon is off", async () => {
	process.env[DAEMON_ENABLED_ENV] = "off";
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	authStorage.keys.setRuntime("local", "local-inference");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const generate = vi.spyOn(tinyTitleClient, "generate").mockResolvedValue("Unexpected title");
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		}),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({ modelRoles: { tiny: "local/lfm2.5-230m" } }),
		modelRegistry: new ModelRegistry(authStorage),
		autoTitle: false,
	});
	const notices: AgentSessionEvent[] = [];
	session.subscribe(event => {
		if (event.type === "notice") notices.push(event);
	});
	try {
		expect(await session.generateTitle("Fix the flaky parser tests")).toBeNull();
		expect(await session.generateTitle("Fix the flaky parser tests")).toBeNull();
		expect(notices).toEqual([
			{
				type: "notice",
				level: "warning",
				message: daemonOffMessage("Automatic session titles"),
				source: "titles",
			},
		]);
		expect(generate).not.toHaveBeenCalled();
	} finally {
		await session.dispose();
		authStorage.close();
	}
});

test("a process that started with the daemon on starts it after daemon.enabled is saved off", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-saved-off-"));
	const agentDir = path.join(home, ".omp", "agent");
	await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify({ daemon: { enabled: false } }));
	using _env = environment({
		[DAEMON_ENABLED_ENV]: undefined,
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_CONFIG_FILES: undefined,
		OMP_CONFIG_ROOT: undefined,
		OMP_PROFILE: undefined,
		PI_PROFILE: undefined,
	});
	setDaemonEnabled(true);
	await using harness = await IsolatedDaemon.create();
	try {
		const client = await daemonClient();
		harness.track(client.welcome.daemon.pid);
		expect(await client.request({ op: "ping" })).toMatchObject({ pid: client.welcome.daemon.pid });
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
}, 30_000);

test("concurrent memory embeddings with the daemon off all fall back, and the reason is reported once", async () => {
	using _env = environment({
		[DAEMON_ENABLED_ENV]: "off",
		NODE_ENV: undefined,
		BUN_ENV: undefined,
		MNEMOPI_NO_EMBEDDINGS: undefined,
		MNEMOPI_EMBEDDING_MODEL: "BAAI/bge-small-en-v1.5",
		MNEMOPI_EMBEDDING_API_URL: undefined,
		MNEMOPI_EMBEDDING_API_KEY: undefined,
		OPENROUTER_BASE_URL: undefined,
		OPENROUTER_API_KEY: undefined,
		OPENAI_API_KEY: undefined,
	});
	await loadMnemopiCore();
	const failures: EmbeddingRequestFailure[] = [];
	const results = await withMnemopiRuntimeOptions(
		{ embeddings: { onRequestFailed: failure => failures.push(failure) } },
		() => Promise.all([embedQuery("first memory query"), embedQuery("second memory query")]),
	);
	expect(results).toEqual([null, null]);
	expect(failures).toEqual([
		{ baseUrl: "local", model: "BAAI/bge-small-en-v1.5", message: daemonOffMessage("Memory embeddings") },
	]);
});
