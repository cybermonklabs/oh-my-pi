import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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

function childSession(prompted = () => {}, skills: (forwarded: readonly Skill[]) => readonly Skill[] = () => []) {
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
		const send = childSession(
			() => {},
			forwarded => forwarded,
		);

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
	const parent = skillAt("/parent", "shared");
	const replacement = skillAt("/child", "shared");
	const childOnly = skillAt("/child", "child-only");
	const send = childSession(
		() => {},
		() => [replacement, childOnly],
	);
	vi.spyOn(skillsModule, "buildSkillPromptMessage").mockImplementation(async skill => ({
		message: `Content of ${skill.filePath}`,
		details: { name: skill.name, path: skill.filePath, lineCount: 1 },
	}));
	await runSubprocess(
		executorOptions("child-autoload", {
			settings: Settings.isolated(),
			skills: [parent],
			autoloadSkillNames: ["shared", "child-only"],
		}),
	);
	expect(send.mock.calls.map(([message]) => (typeof message === "string" ? message : message.details))).toEqual([
		{ name: "shared", path: replacement.filePath },
		{ name: "child-only", path: childOnly.filePath },
	]);
});

it("keeps SDK autoloadSkills working with a child replacement and a caller-only fallback", async () => {
	const parent = skillAt("/parent", "shared");
	const replacement = skillAt("/child", "shared");
	const sdkOnly = skillAt("/sdk", "sdk-only");
	const send = childSession(
		() => {},
		() => [replacement],
	);
	vi.spyOn(skillsModule, "buildSkillPromptMessage").mockImplementation(async skill => ({
		message: `Content of ${skill.filePath}`,
		details: { name: skill.name, path: skill.filePath, lineCount: 1 },
	}));
	await runSubprocess(
		executorOptions("sdk-autoload", {
			settings: Settings.isolated(),
			skills: [parent],
			autoloadSkills: [parent, sdkOnly],
		}),
	);
	expect(send.mock.calls.map(([message]) => (typeof message === "string" ? message : message.details))).toEqual([
		{ name: "shared", path: replacement.filePath },
		{ name: "sdk-only", path: sdkOnly.filePath },
	]);
});

it("only lets internal spawners merge discovery, and keeps an agent's skills allowlist fixed", async () => {
	const supplied = skillAt("/sdk", "curated");
	const { emit, subscribe } = sessionEvents();
	const session = {
		...childSessionDefaults(),
		skills: [supplied],
		subscribe,
		prompt: async () => {
			emit(yieldEnd({ ok: true }));
			return true;
		},
	} as unknown as AgentSession;
	const created = mockCreateAgentSession(session);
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

// A parent session with no skills hands each subagent the one shared, frozen
// empty skill list (`spawnedSubagentSkills`, extensibility/skills.ts). The
// subagent's own extension contributes a skill through `resources_discover`
// at startup, and the merge (`#mergeDiscoveredSkillDirectories`,
// session/session-tools.ts) must replace that shared list, not write into it.
// Path: runStructuredSubagent with the real createAgentSession (the spy only
// records what it is given and what it returns), so the extension loads from
// its file and the real startup discovery and autoload run.
// If this regresses, a skill one subagent discovers leaks into every later
// subagent of a parent with no skills, or the discovery throws.
it("delivers a skill discovered by a subagent spawned from a session with no skills", async () => {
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

		const parentSkills: Skill[] = [];
		// Extension paths the parent forwards to the subagents it spawns.
		let parentExtensionPaths = [extPath];
		const parent = {
			cwd: root,
			hasUI: false,
			settings: Settings.isolated({
				"task.isolation.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
				"async.enabled": false,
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
			skills: parentSkills,
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			get extensionPaths() {
				return parentExtensionPaths;
			},
			customToolPaths: [],
		} as unknown as ToolSession;

		const forwardedSkills: Array<readonly Skill[] | undefined> = [];
		const createAgentSession = sdkModule.createAgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			forwardedSkills.push(options?.skills);
			const created = await createAgentSession(options);
			children.push(created.session);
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
		const sharedEmptySkills = skillsModule.spawnedSubagentSkills([]);

		const first = await spawn(agentIds[0]);
		expect(first.result.exitCode, first.result.error).toBe(0);
		// The subagent session started from the shared frozen empty list...
		expect(forwardedSkills[0]).toBe(sharedEmptySkills);
		// ...and its own extension's skill reached it.
		expect(children[0]?.skills.map(skill => skill.name)).toEqual(["subagent-found-skill"]);
		// The agent autoloads it: the skill body reaches the subagent's model.
		const firstRequests = model.calls.length;
		expect(firstRequests).toBeGreaterThan(0);
		expect(JSON.stringify(model.calls[0]?.context.messages)).toContain("Found skill body.");

		// The same parent, now forwarding no extension, spawns again.
		parentExtensionPaths = [];
		const second = await spawn(agentIds[1]);
		expect(second.result.exitCode, second.result.error).toBe(0);
		expect(forwardedSkills[1]).toBe(sharedEmptySkills);
		expect(children[1]?.skills).toEqual([]);
		expect(model.calls.length).toBeGreaterThan(firstRequests);
		for (const call of model.calls.slice(firstRequests)) {
			expect(JSON.stringify(call.context.messages)).not.toContain("Found skill body.");
		}

		expect(parent.skills).toEqual([]);
		const shared = skillsModule.spawnedSubagentSkills([]);
		expect(shared).toEqual([]);
		expect(Object.isFrozen(shared)).toBe(true);
	} finally {
		await Promise.all(children.map(child => child.dispose()));
		for (const id of agentIds) AgentRegistry.global().unregister(id);
		unregisterCustomApis(mockApiSource);
		authStorage.close();
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

describe("subagent session_init persistence ordering (regression: PR #9379 review)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const baseOptions = executorOptions("subagent-startup", { settings: Settings.isolated() });

	/**
	 * A subagent session whose runner, session_init persistence and discovery
	 * are observable. Built inline (rather than via createMockSession + post-hoc
	 * field assignment) so every overridden member is part of the object literal
	 * the single `as unknown as AgentSession` cast applies to, not an assignment
	 * against an already-typed (and therefore readonly-checked) reference.
	 */
	function createStartupSession(overrides: {
		systemPromptParts: string[];
		appendSessionInit: (init: { systemPrompt: string[] }) => string;
		discoverStartupSkillPaths: () => Promise<void>;
		onSessionStart?: (actions: ExtensionActions) => void;
		sendUserMessage?: () => Promise<void>;
	}): AgentSession {
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const emit = (event: AgentSessionEvent) => {
			for (const listener of listeners) listener(event);
		};
		let actions: ExtensionActions | undefined;
		return {
			...childSessionDefaults(),
			state: { messages: [] as unknown[] },
			skills: [],
			agent: { state: { systemPrompt: overrides.systemPromptParts } },
			getAgentId: () => undefined,
			model: undefined,
			extensionRunner: {
				initialize: (initialActions: ExtensionActions) => {
					actions = initialActions;
				},
				onError: vi.fn(),
				emit: vi.fn(async (event: { type: string }) => {
					if (event.type === "session_start" && actions) overrides.onSessionStart?.(actions);
					return undefined;
				}),
				sends: new ExtensionSendQueue(),
			},
			sessionManager: { appendSessionInit: overrides.appendSessionInit },
			getActiveToolNames: () => ["read", "yield"],
			getEnabledToolNames: () => ["read", "yield"],
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => {
					const index = listeners.indexOf(listener);
					if (index >= 0) listeners.splice(index, 1);
				};
			},
			prompt: async (_text: string, _options?: PromptOptions) => {
				emit({
					type: "tool_execution_end",
					toolCallId: "tool-1",
					toolName: "yield",
					result: { content: [{ type: "text", text: "done" }], details: { status: "success", data: {} } },
					isError: false,
				});
			},
			sendCustomMessage: vi.fn(async () => {}),
			sendUserMessage: overrides.sendUserMessage ?? vi.fn(async () => {}),
			getLastAssistantMessage: () => undefined,
			discoverStartupSkillPaths: overrides.discoverStartupSkillPaths,
		} as unknown as AgentSession;
	}

	it("persists session_init.systemPrompt after startup skill discovery has run, not before", async () => {
		// A mutable "live" system prompt: discoverStartupSkillPaths appends to it,
		// mirroring session-tools.ts's refreshBaseSystemPrompt rebuilding
		// session.agent.state.systemPrompt when a resources_discover handler
		// contributes a directory.
		const systemPromptParts = ["base prompt"];
		const appendSessionInitCalls: Array<{ systemPrompt: string[] }> = [];
		const session = createStartupSession({
			systemPromptParts,
			appendSessionInit: init => {
				// Copy: the live prompt array keeps changing after this record is written.
				appendSessionInitCalls.push({ systemPrompt: [...init.systemPrompt] });
				return "init-id";
			},
			discoverStartupSkillPaths: async () => {
				systemPromptParts.push("discovered skill notice");
			},
		});

		mockCreateAgentSession(session);

		await runSubprocess({ ...baseOptions });

		// One session_init at spawn, inside the Agent Hub's bounded prefix read
		// (persisted-agents.ts), and a newer one after discovery: cold revival
		// (persisted-revive.ts) replays the latest, so it must carry the
		// post-discovery prompt, not the pre-discovery snapshot.
		expect(appendSessionInitCalls).toHaveLength(2);
		expect(appendSessionInitCalls.at(-1)?.systemPrompt).toEqual(["base prompt", "discovered skill notice"]);
	});

	it("runs a session_start-triggered turn after discovery and session_init (regression: PR #9379 review, executor.ts startup sends)", async () => {
		// The turn must see the child's discovered skills, and its records must
		// follow session_init: persisted-agents.ts reads agent metadata from the
		// first records of the session file only. The spawn record comes first;
		// discovery changes the prompt, so a newer record follows before the send.
		const order: string[] = [];
		const systemPromptParts = ["base prompt"];
		const session = createStartupSession({
			systemPromptParts,
			appendSessionInit: () => {
				order.push("session_init");
				return "init-id";
			},
			discoverStartupSkillPaths: async () => {
				order.push("discovery");
				systemPromptParts.push("discovered skill notice");
			},
			onSessionStart: actions => actions.sendUserMessage("hello from session_start"),
			sendUserMessage: async () => {
				order.push("send");
			},
		});

		mockCreateAgentSession(session);

		await runSubprocess({ ...baseOptions });

		expect(order).toEqual(["session_init", "discovery", "session_init", "send"]);
	});
});
