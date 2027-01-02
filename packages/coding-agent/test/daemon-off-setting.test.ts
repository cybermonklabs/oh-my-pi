import { afterEach, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../src/config/model-registry";
import { bindEffects } from "../src/config/registry";
import { Settings } from "../src/config/settings";
import { daemonDisabled, daemonOffMessage } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";
import { cfgDaemonEnabled } from "../src/daemon/settings";
import { textPredictionBackend } from "../src/predict/client";
import { AgentSession, type AgentSessionEvent } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { tinyTitleClient } from "../src/tiny/title-client";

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
