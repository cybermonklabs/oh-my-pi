import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as discoveryHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { ExtensionRunner, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const EXTENSION_SKILL = "extension-contributed-skill";

/**
 * An extension's `resources_discover` handler returns `skillPaths`, and the session lists the skills
 * in those folders. Two paths build the session's skill list again from disk: a `skill://` read of a
 * name the session has no skill for (`rediscoverSkillsForUnknownName`), and a skill a tool wrote
 * (`reloadSkills`, after `manage_skill` or `learn`). Each must keep the extension's folders; without
 * them one such rebuild removes every extension-contributed skill for the rest of the session.
 */
describe("skill rediscovery keeps the skill folders resources_discover returned", () => {
	let tempDir = "";
	let originalHome: string | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-rediscovery-extension-skills-")));
		const homeDir = path.join(tempDir, "home");
		await fs.mkdir(homeDir, { recursive: true });
		// Discovery reads `os.homedir()` and the agent dir; left alone they scan the real user's skills and plugins.
		originalHome = process.env.HOME;
		process.env.HOME = homeDir;
		vi.spyOn(os, "homedir").mockReturnValue(homeDir);
		setAgentDir(path.join(homeDir, ".omp", "agent"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		vi.restoreAllMocks();
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		__resetDirsFromEnvForTests();
		await removeWithRetries(tempDir);
	});

	const skillNames = (target: AgentSession): string[] => target.skills.map(skill => skill.name);

	/** A session whose only extension returns a folder, outside any skill root, holding {@link EXTENSION_SKILL}. */
	async function startSession(): Promise<AgentSession> {
		const cwd = path.join(tempDir, "project");
		await fs.mkdir(cwd, { recursive: true });
		const contributedDir = path.join(tempDir, "contributed");
		await Bun.write(
			path.join(contributedDir, EXTENSION_SKILL, "SKILL.md"),
			`---\nname: ${EXTENSION_SKILL}\ndescription: Contributed through resources_discover.\n---\n\nbody\n`,
		);
		const extPath = path.join(tempDir, "ext", "contribute-skills.ts");
		await Bun.write(
			extPath,
			`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(contributedDir)}] }));
}
`,
		);
		const loaded = await loadExtensions([extPath], cwd);
		expect(loaded.errors).toEqual([]);

		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});
		authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const sessionManager = SessionManager.inMemory(cwd);
		const extensionRunner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			cwd,
			sessionManager,
			modelRegistry,
		);
		const started = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"skills.enabled": true,
				"skills.enableCodexUser": false,
				"skills.enableClaudeUser": false,
				"skills.enableClaudeProject": false,
			}),
			modelRegistry,
			extensionRunner,
		});
		session = started;
		await initializeExtensions(started, { reportSendError: () => {}, reportRuntimeError: () => {} });
		expect(skillNames(started)).toContain(EXTENSION_SKILL);
		return started;
	}

	it("keeps them after a skill:// read of a name the session has no skill for", async () => {
		const started = await startSession();
		const skills = started.skills;
		const rediscoveries = vi.spyOn(discoveryHelpers, "clearPluginRootsAndCaches");
		const toolSession = { skills, skillRediscoveryHost: () => started.skillRediscoveryHost() };
		const context = { skills, session: toolSession as unknown as ToolSession };

		await expect(
			new SkillProtocolHandler().resolve(parseInternalUrl("skill://no-such-skill-zz"), context),
		).rejects.toThrow("Unknown skill: no-such-skill-zz");

		// The miss rediscovered once and found nothing new, so the list (and the prompt built from it) stays.
		expect(rediscoveries).toHaveBeenCalledTimes(1);
		expect(skillNames(started)).toContain(EXTENSION_SKILL);
		expect(started.skills).toBe(skills);
	});

	it("keeps them when a tool writes a skill and the session reloads its skills", async () => {
		const started = await startSession();
		// What manage_skill leaves on disk: a new project skill at `<cwd>/.omp/skills/<name>/SKILL.md`.
		await Bun.write(
			path.join(tempDir, "project", ".omp", "skills", "written-skill", "SKILL.md"),
			"---\nname: written-skill\ndescription: Written by a tool after the session started.\n---\n\nbody\n",
		);

		await started.reloadSkills();

		expect(skillNames(started)).toContain("written-skill");
		expect(skillNames(started)).toContain(EXTENSION_SKILL);
	});
});
