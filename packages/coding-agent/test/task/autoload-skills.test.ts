import { afterEach, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import type { ExtensionActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import * as skillsModule from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	yieldEnd,
} from "../helpers/Ucodingagen10";

afterEach(() => vi.restoreAllMocks());

/** `skills`: what the child holds after its startup discovery, given the list its spawner forwarded. */
function childSession(
	prompted = () => {},
	skills: (forwarded: readonly Skill[]) => readonly Skill[] = forwarded => forwarded,
) {
	const { emit, subscribe } = sessionEvents();
	const sendCustomMessage = vi.fn<AgentSession["sendCustomMessage"]>(async () => true);
	const session = {
		...childSessionDefaults(),
		get skills() {
			return skills(create.mock.calls.at(-1)?.[0]?.skills ?? []);
		},
		subscribe,
		sendCustomMessage,
		prompt: async () => {
			prompted();
			emit(yieldEnd({ ok: true }));
			return true;
		},
	};
	const create = mockCreateAgentSession(session as unknown as AgentSession);
	return sendCustomMessage;
}

/** Renders each skill as the file it came from; no file is read. */
function mockSkillBodies() {
	vi.spyOn(skillsModule, "buildSkillPromptMessage").mockImplementation(async skill => ({
		message: `Content of ${skill.filePath}`,
		details: { name: skill.name, path: skill.filePath, lineCount: 1 },
	}));
}

const sentSkills = (send: Mock<AgentSession["sendCustomMessage"]>) =>
	send.mock.calls.map(([message]) => (typeof message === "string" ? message : message.details));

function skillAt(root: string, name: string, description = name): Skill {
	const baseDir = path.join(root, name);
	return { name, description, baseDir, filePath: path.join(baseDir, "SKILL.md"), source: "user" };
}

function loadSkills(skills: Skill[]) {
	return runSubprocess(
		executorOptions("subagent-skills", { settings: Settings.isolated(), skills, autoloadSkills: skills }),
	);
}

it("injects all autoloaded skills silently and in order before the task prompt", async () => {
	const order: string[] = [];
	const send = childSession(() => order.push("prompt"));
	send.mockImplementation(async message => {
		if (typeof message === "string") throw new Error("Expected a custom skill message");
		order.push((message.details as { name: string }).name);
		return true;
	});
	const skills = [skillAt("/skills", "alpha"), skillAt("/skills", "beta")];
	vi.spyOn(skillsModule, "buildSkillPromptMessage").mockImplementation(async skill => ({
		message: `Content of ${skill.name}`,
		details: { name: skill.name, path: skill.filePath, lineCount: 1 },
	}));

	await loadSkills(skills);

	expect(order).toEqual(["alpha", "beta", "prompt"]);
	expect(send.mock.calls).toEqual(
		skills.map(({ name, filePath }) => [
			{
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: expect.stringContaining(`Content of ${name}`),
				display: false,
				details: { name, path: filePath },
			},
			{ triggerTurn: false },
		]),
	);
});

it("does not send a skill message without any autoloads", async () => {
	const send = childSession();
	await loadSkills([]);
	expect(send).not.toHaveBeenCalled();
});

it("delivers a skill added after the parent session's skill list was loaded", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-late-skill-"));
	try {
		const baseDir = path.join(root, "late-skill");
		const filePath = path.join(baseDir, "SKILL.md");
		await fs.mkdir(baseDir);
		await Bun.write(filePath, "---\nname: late-skill\ndescription: Added after startup.\n---\n\nLate skill body.\n");
		const lateSkill: Skill = {
			name: "late-skill",
			description: "Added after startup.",
			filePath,
			baseDir,
			source: "user",
		};

		let parentSkills: Skill[] = [];
		const refreshSkills = vi.fn(async () => {
			parentSkills = [lateSkill];
		});
		const parent = {
			cwd: root,
			hasUI: false,
			settings: Settings.isolated({ "task.isolation.enabled": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [],
			getPlanModeState: () => undefined,
			get skills() {
				return parentSkills;
			},
			refreshSkills,
		} as unknown as ToolSession;

		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "late-agent",
					description: "Autoloads a late skill",
					systemPrompt: "test",
					source: "project",
					autoloadSkills: ["late-skill"],
				},
			],
			projectAgentsDir: null,
		});
		const send = childSession();

		await runStructuredSubagent({
			session: parent,
			invocationKind: "task",
			assignment: "do work",
			agent: "late-agent",
		});

		expect(refreshSkills).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: expect.stringContaining("Late skill body."),
			}),
			{ triggerTurn: false },
		);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

it("resolves autoload names against the child's replaced and newly discovered skills", async () => {
	const replacement = skillAt("/child", "shared");
	const childOnly = skillAt("/child", "child-only");
	const send = childSession(undefined, () => [replacement, childOnly]);
	mockSkillBodies();
	await runSubprocess(
		executorOptions("child-autoload", {
			settings: Settings.isolated(),
			skills: [skillAt("/parent", "shared")],
			autoloadSkillNames: ["shared", "child-only", "nowhere"],
		}),
	);
	expect(sentSkills(send)).toEqual([
		{ name: "shared", path: replacement.filePath },
		{ name: "child-only", path: childOnly.filePath },
	]);
});

it("autoloads a skill object from the child when it has one of that name, else from the caller", async () => {
	const parent = skillAt("/parent", "shared");
	const replacement = skillAt("/child", "shared");
	const sdkOnly = skillAt("/sdk", "sdk-only");
	const send = childSession(undefined, () => [replacement]);
	mockSkillBodies();
	await runSubprocess(
		executorOptions("sdk-autoload", {
			settings: Settings.isolated(),
			skills: [parent],
			autoloadSkills: [parent, sdkOnly],
		}),
	);
	expect(sentSkills(send)).toEqual([
		{ name: "shared", path: replacement.filePath },
		{ name: "sdk-only", path: sdkOnly.filePath },
	]);
});

it("lets only a caller that asks merge the child's discovery, and keeps an agent's skills allowlist fixed", async () => {
	const supplied = skillAt("/sdk", "curated");
	childSession();
	const created = vi.mocked(sdkModule.createAgentSession);
	const options = executorOptions("fixed-skills", { settings: Settings.isolated(), skills: [supplied] });
	await runSubprocess(options);
	await runSubprocess({ ...options, mergeDiscoveredSkillPaths: true });
	await runSubprocess({ ...options, mergeDiscoveredSkillPaths: true, agent: { ...options.agent, skills: [] } });
	expect(created.mock.calls.map(([options]) => [options?.skills, options?.mergeDiscoveredSkillPaths])).toEqual([
		[[supplied], false],
		[[supplied], true],
		[[], false],
	]);
});

// The real session and the real discovery: only the model and the agent list are stand-ins.
it("gives a subagent the skill its own extension contributes, in its prompt, its autoload and its session_init", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-subagent-found-skill-"));
	const mockApiSource = "test/autoload-skills-subagent-discovery";
	const authStorage = createInMemoryAuthStorage();
	const agentIds = ["FoundSkillFirst", "FoundSkillSecond"];
	const children: AgentSession[] = [];
	try {
		const skillsDir = path.join(root, "skills");
		await Bun.write(
			path.join(skillsDir, "subagent-found-skill", "SKILL.md"),
			"---\nname: subagent-found-skill\ndescription: Found by the subagent's own extension.\n---\n\nFound skill body.\n",
		);
		const extPath = path.join(root, "ext", "skill-finder.ts");
		await Bun.write(
			extPath,
			`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(skillsDir)}] }));
}
`,
		);

		registerMockApi(mockApiSource);
		authStorage.keys.setRuntime("mock", "test-key");
		const model = createMockModel({ id: "subagent-model", handler: () => ({ content: ["Done."] }) });
		const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		const find = modelRegistry.find.bind(modelRegistry);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
			provider === "mock" && id === model.id ? model : find(provider, id),
		);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
		vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model]);
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "skill-agent",
					description: "Autoloads the skill its extension finds",
					systemPrompt: "test",
					source: "project",
					tools: ["read"],
					autoloadSkills: ["subagent-found-skill"],
				},
			],
			projectAgentsDir: null,
		});

		// Extension paths the parent forwards to the subagents it spawns.
		let parentExtensionPaths = [extPath];
		const parent = {
			cwd: root,
			hasUI: false,
			settings: Settings.isolated({
				"task.isolation.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"advisor.enabled": false,
				modelRoles: { default: `mock/${model.id}` },
			}),
			authStorage,
			modelRegistry,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			get extensionPaths() {
				return parentExtensionPaths;
			},
			customToolPaths: [],
		} as unknown as ToolSession;

		/** The prompts of each `session_init` the children wrote, oldest first. */
		const storedPrompts: string[] = [];
		const createAgentSession = sdkModule.createAgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createAgentSession(options);
			children.push(created.session);
			const { sessionManager } = created.session;
			const append = sessionManager.appendSessionInit.bind(sessionManager);
			vi.spyOn(sessionManager, "appendSessionInit").mockImplementation(init => {
				storedPrompts.push(init.systemPrompt.join("\n"));
				return append(init);
			});
			return created;
		});
		const spawn = (id: string) =>
			runStructuredSubagent({
				session: parent,
				invocationKind: "task",
				assignment: "do work",
				agent: "skill-agent",
				structured: false,
				identity: { id },
				keepAlive: false,
			});

		const first = await spawn(agentIds[0]!);
		expect(first.result.exitCode, first.result.error).toBe(0);
		expect(children[0]?.skills.map(skill => skill.name)).toEqual(["subagent-found-skill"]);
		const firstRequests = model.calls.length;
		expect(firstRequests).toBeGreaterThan(0);
		const [request] = model.calls;
		expect(JSON.stringify(request?.context.messages)).toContain("Found skill body.");
		expect(JSON.stringify(request?.context.systemPrompt)).toContain("Found by the subagent's own extension.");
		// Cold revival replays the newest `session_init`: it has to hold the prompt the model got.
		expect(storedPrompts.at(-1)).toContain("Found by the subagent's own extension.");

		// The same parent, now forwarding no extension, spawns again.
		parentExtensionPaths = [];
		const second = await spawn(agentIds[1]!);
		expect(second.result.exitCode, second.result.error).toBe(0);
		expect(children[1]?.skills).toEqual([]);
		expect(model.calls.length).toBeGreaterThan(firstRequests);
		expect(JSON.stringify(model.calls.slice(firstRequests).map(call => call.context.messages))).not.toContain(
			"Found skill body.",
		);
		expect(parent.skills).toEqual([]);
	} finally {
		await Promise.all(children.map(child => child.dispose()));
		for (const id of agentIds) AgentRegistry.global().unregister(id);
		unregisterCustomApis(mockApiSource);
		authStorage.close();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

// Readers of agent metadata look at the first records of the session file only, so `session_init` has to precede what a
// startup send writes, and the turn that send starts has to see the child's discovered skills.
it("runs a turn session_start sends after session_init and after discovery", async () => {
	const order: string[] = [];
	const { emit, subscribe } = sessionEvents();
	let actions: ExtensionActions | undefined;
	mockCreateAgentSession({
		...childSessionDefaults(),
		skills: [],
		extensionRunner: {
			initialize: (initialActions: ExtensionActions) => {
				actions = initialActions;
			},
			onError: () => {},
			emit: async (event: { type: string }) => {
				if (event.type === "session_start") void actions?.sendUserMessage("hello from session_start");
			},
			sends: new ExtensionSendQueue(),
		},
		sessionManager: { appendSessionInit: () => void order.push("session_init") },
		discoverStartupSkillPaths: async () => void order.push("discovery"),
		sendUserMessage: async () => void order.push("send"),
		subscribe,
		prompt: async () => {
			emit(yieldEnd({ ok: true }));
			return true;
		},
	} as unknown as AgentSession);

	await runSubprocess(executorOptions("subagent-startup", { settings: Settings.isolated() }));

	expect(order).toEqual(["session_init", "discovery", "send"]);
});
