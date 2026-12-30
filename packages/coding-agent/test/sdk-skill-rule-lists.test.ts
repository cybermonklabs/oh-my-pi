import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { TSchema } from "@oh-my-pi/pi-ai";
import {
	getActiveRules,
	onActiveRulesChange,
	type Rule,
	resetActiveRulesForTests,
	setActiveRules,
} from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import {
	getActiveSkills,
	resetActiveSkillsForTests,
	type Skill,
	setActiveSkills,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MCPToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/mcp";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { runBun } from "./helpers/Ucodingagen30";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function skill(name: string): Skill {
	return {
		name,
		description: `${name} skill`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source: "test",
	};
}

function rule(name: string): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content: `# ${name}`,
		description: `${name} rule`,
		_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
	};
}

/** The `skill://` and `rule://` completions of a caller that names no session, such as the TUI's autocomplete. */
async function unscoped(): Promise<{ skills: string[]; rules: string[] }> {
	return {
		skills: (await new SkillProtocolHandler().complete()).map(entry => entry.value),
		rules: (await new RuleProtocolHandler().complete()).map(entry => entry.value),
	};
}

/** What `rule://<name>` resolves to for a caller that names no session: the rule's content, or the error. */
function resolveRule(name: string): Promise<string> {
	return InternalUrlRouter.instance()
		.resolve(`rule://${name}`)
		.then(
			resource => String(resource.content),
			(error: Error) => error.message,
		);
}

/** Settings a startup waits on until `release`: `reached` settles when it asks for them, after it checks its id is free. */
function heldSettings(): { settings: Promise<Settings>; reached: Promise<void>; release: () => void } {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const settings = {
		// oxlint-disable-next-line unicorn/no-thenable -- the startup awaits these settings; `then` marks the moment it does.
		then(resolve: (value: Settings) => void, reject: (reason: unknown) => void) {
			reached.resolve();
			gate.promise.then(() => resolve(Settings.isolated()), reject);
		},
	} as unknown as Promise<Settings>;
	return { settings, reached: reached.promise, release: () => gate.resolve() };
}

/** A custom tool module at a new path in `dir`, so its first import in this process is cold. */
async function customTool(dir: string, name: string, body: string): Promise<string> {
	const module = path.join(dir, `${name}.ts`);
	await Bun.write(module, body);
	return module;
}

describe("skill:// and rule:// lists a top-level session publishes", () => {
	const tempDirs: string[] = [];
	const live: AgentSession[] = [];
	const before = { skills: ["before"], rules: ["before"] };
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		setActiveSkills([skill("before")]);
		setActiveRules([rule("before")]);
	});

	afterEach(async () => {
		try {
			for (const session of live.splice(0)) await session.dispose();
			await AgentLifecycleManager.global().dispose();
		} finally {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			vi.restoreAllMocks();
			resetActiveSkillsForTests();
			resetActiveRulesForTests();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	});

	/** Starts a top-level session whose own skill and rule are `<name>-skill` and `<name>-rule`. */
	async function open(name: string, options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-skill-rule-lists-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: path.join(tempDir, "agent"),
			authStorage,
			modelRegistry,
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(cwd),
			skills: [skill(`${name}-skill`)],
			rules: [rule(`${name}-rule`)],
			toolNames: [],
			agentId: name,
			agentDisplayName: name,
			...options,
		});
		live.push(session);
		return session;
	}

	async function end(session: AgentSession): Promise<void> {
		live.splice(live.indexOf(session), 1);
		await session.dispose();
	}

	/** Registers a `session_shutdown` hook that records what `rule://<name>` resolves to. */
	function onShutdownResolve(name: string, seen: { rule?: string }): CreateAgentSessionOptions["extensions"] {
		return [
			api => {
				api.on("session_shutdown", async () => {
					seen.rule = await resolveRule(name);
				});
			},
		];
	}

	it.each([
		{
			failure: "is replaced after taking its agent id",
			error: 'Agent "late" was replaced during session initialization.',
			options: (): Partial<CreateAgentSessionOptions> => {
				const agentRegistry = new AgentRegistry();
				spyOn(agentRegistry, "attachSession").mockReturnValue(false);
				return { agentRegistry };
			},
		},
		{
			failure: "fails its initial system prompt build after taking its agent id",
			error: "prompt refused",
			options: (): Partial<CreateAgentSessionOptions> => ({
				systemPrompt: () => {
					throw new Error("prompt refused");
				},
			}),
		},
	])("keeps the live session's lists when a later startup $failure", async ({ error, options }) => {
		await open("host");

		await expect(open("late", options())).rejects.toThrow(error);

		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("puts back the lists published before a session when it ends", async () => {
		const first = await open("first");
		const second = await open("second");
		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });

		await end(second);
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });

		await end(first);
		expect(await unscoped()).toEqual(before);
	});

	it("leaves the lists another session published since when a session ends", async () => {
		const first = await open("first");
		await open("second");

		await end(first);

		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
	});

	it("leaves a newer session's skills when an older session that shares its skill list ends", async () => {
		const shared = [skill("shared")];
		const first = await open("first", { skills: shared });
		await open("second", { skills: shared });

		await end(first);

		expect(await unscoped()).toEqual({ skills: ["shared"], rules: ["second-rule"] });
	});

	it("puts back only the list still its own when a session ends", async () => {
		const session = await open("only");
		setActiveRules([rule("other")]);

		await end(session);

		expect(await unscoped()).toEqual({ skills: ["before"], rules: ["other"] });
	});

	it("lets a session's shutdown hooks resolve its own rules", async () => {
		const seen: { rule?: string } = {};
		const session = await open("only", { extensions: onShutdownResolve("only-rule", seen) });

		await end(session);

		expect(seen.rule).toBe("# only-rule");
		expect(await unscoped()).toEqual(before);
	});

	it("puts back the lists published before a session whose disposal rejects", async () => {
		await open("first");
		const second = await open("second");
		spyOn(second.sessionManager, "close").mockRejectedValue(new Error("session file write failed"));
		live.splice(live.indexOf(second), 1);

		await expect(second.dispose()).rejects.toThrow("session file write failed");

		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("puts back the lists published before a session whose disposer throws", async () => {
		await open("first");
		const second = await open("second");
		second.addDisposer(() => {
			throw new Error("disposer failed");
		});
		live.splice(live.indexOf(second), 1);

		await expect(second.dispose()).rejects.toThrow("disposer failed");

		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("keeps a session's lists until its teardown settles when an overlapping dispose rejects", async () => {
		await open("first");
		const inHook = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const seen: { rule?: string } = {};
		const holder: { session?: AgentSession } = {};
		const second = await open("second", {
			extensions: [
				api => {
					api.on("session_shutdown", async () => {
						// A disposer registered during teardown runs, and throws, in the next dispose call's `beginDispose`.
						holder.session?.addDisposer(() => {
							throw new Error("disposer failed");
						});
						inHook.resolve();
						await release.promise;
						seen.rule = await resolveRule("second-rule");
					});
				},
			],
		});
		holder.session = second;
		live.splice(live.indexOf(second), 1);

		const teardown = second.dispose();
		await inHook.promise;
		await expect(second.dispose()).rejects.toThrow("disposer failed");
		const duringTeardown = await unscoped();
		release.resolve();
		await teardown;

		expect(duringTeardown).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
		expect(seen.rule).toBe("# second-rule");
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("keeps a session's lists during shutdown when startup cleanup overlaps a rejected dispose", async () => {
		await open("first");
		const refreshStarted = Promise.withResolvers<AgentSession>();
		const rejectRefresh = Promise.withResolvers<void>();
		const inHook = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		const seen: { rule?: string } = {};
		let catalogChanged = false;
		const holder: { session?: AgentSession } = {};
		const tool: CustomTool<TSchema, MCPToolDetails> = {
			name: "mcp__probe",
			label: "MCP probe",
			description: "a tool the MCP catalog gains during startup",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		spyOn(MCPManager.prototype, "getTools").mockImplementation(() => (catalogChanged ? [tool] : []));
		spyOn(AgentSession.prototype, "refreshMCPTools").mockImplementation(function (this: AgentSession) {
			refreshStarted.resolve(this);
			return rejectRefresh.promise;
		});

		const startup = open("second", {
			enableMCP: true,
			extensions: [
				api => {
					catalogChanged = true;
					api.on("session_shutdown", async () => {
						holder.session?.addDisposer(() => {
							throw new Error("disposer failed");
						});
						inHook.resolve();
						await releaseHook.promise;
						seen.rule = await resolveRule("second-rule");
					});
				},
			],
		}).then(
			() => undefined,
			(error: Error) => error.message,
		);
		const second = await refreshStarted.promise;
		holder.session = second;
		const teardown = second.dispose();
		await inHook.promise;
		rejectRefresh.reject(new Error("startup refresh failed"));
		try {
			expect(await startup).toBe("startup refresh failed");
			expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
		} finally {
			releaseHook.resolve();
			await teardown;
		}
		expect(seen.rule).toBe("# second-rule");
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("lets a startup that fails after taking its agent id run its shutdown hooks on its own rules", async () => {
		await open("host");
		const seen: { rule?: string } = {};
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);

		await expect(open("late", { agentRegistry, extensions: onShutdownResolve("late-rule", seen) })).rejects.toThrow(
			'Agent "late" was replaced during session initialization.',
		);

		expect(seen.rule).toBe("# late-rule");
	});

	it("lets a starting session's own extension factory resolve its rules and list its skills", async () => {
		await open("host");
		const seen: { rule?: string; skills?: string[] } = {};

		await open("starting", {
			extensions: [
				async () => {
					seen.rule = await resolveRule("starting-rule");
					seen.skills = (await unscoped()).skills;
				},
			],
		});

		expect(seen).toEqual({ rule: "# starting-rule", skills: ["starting-skill"] });
	});

	/**
	 * A top-level startup under the id `shared` that names the ref it expects: it finds the id free, then waits for its
	 * settings (`waiting`), so a session that takes the id meanwhile gets its registration refused. Its MCP discovery,
	 * which runs after its builtin tools are built, holds it there until `finish` if it gets that far.
	 */
	function refusedStartup(options: Partial<CreateAgentSessionOptions> = {}) {
		const held = heldSettings();
		const atDiscovery = Promise.withResolvers<void>();
		const discoveryGate = Promise.withResolvers<void>();
		spyOn(MCPManager.prototype, "discoverAndConnect").mockImplementation(async () => {
			atDiscovery.resolve();
			await discoveryGate.promise;
			return { tools: [], errors: new Map(), connectedServers: [], exaApiKeys: [] };
		});
		const outcome = open("refused", {
			agentId: "shared",
			expectedAgentRef: null,
			settings: undefined,
			settingsManager: held.settings,
			enableMCP: true,
			...options,
		}).then(
			() => "started",
			(error: Error) => error.message,
		);
		return {
			waiting: held.reached,
			/** Lets the startup go on until it is held in its MCP discovery, or has settled without getting there. */
			proceed: async (): Promise<void> => {
				held.release();
				await Promise.race([atDiscovery.promise, outcome]);
			},
			finish: (): Promise<string> => {
				held.release();
				discoveryGate.resolve();
				return outcome;
			},
		};
	}

	it("publishes neither list from a later startup that is refused its agent id", async () => {
		const startup = refusedStartup();
		await startup.waiting;
		await open("live", { agentId: "shared" });
		const published: string[][] = [];
		const stopObserving = onActiveRulesChange(() => published.push(getActiveRules().map(entry => entry.name)));
		try {
			await startup.proceed();
			const duringStartup = await unscoped();

			expect(await startup.finish()).toContain("already owned by another session generation");
			expect(duringStartup).toEqual({ skills: ["live-skill"], rules: ["live-rule"] });
			expect(published).toEqual([]);
			expect(await unscoped()).toEqual({ skills: ["live-skill"], rules: ["live-rule"] });
		} finally {
			stopObserving();
			await startup.finish();
			MCPManager.setInstance(undefined);
		}
	});

	it("publishes a starting session's lists only while it holds its agent id", async () => {
		await open("live");
		const agents = AgentRegistry.global();
		let taken: AgentRef | undefined;
		const stopWatching = agents.onChange(event => {
			if (event.type !== "registered" || event.ref.id !== "lost" || taken) return;
			taken = event.ref;
			// Another session takes the id back as soon as anything else runs.
			queueMicrotask(() => agents.unregister("lost", event.ref));
		});
		// Whether the startup held its id at each notification that published its rules. The notification that hands
		// the lists back once the startup fails publishes the live session's rules, and is not counted.
		const heldAtPublication: boolean[] = [];
		const stopObserving = onActiveRulesChange(() => {
			if (getActiveRules().some(entry => entry.name === "lost-rule")) {
				heldAtPublication.push(taken !== undefined && agents.get("lost") === taken);
			}
		});
		try {
			await expect(open("lost", { expectedAgentRef: null })).rejects.toThrow(
				'Agent "lost" was replaced during session initialization.',
			);
			expect(heldAtPublication).toEqual([true]);
			expect(await unscoped()).toEqual({ skills: ["live-skill"], rules: ["live-rule"] });
		} finally {
			stopWatching();
			stopObserving();
		}
	});

	it("refuses a starting session whose agent id a listener takes back in the step that registered it, before its extensions run", async () => {
		await open("live");
		const agents = AgentRegistry.global();
		let removed = false;
		const stopWatching = agents.onChange(event => {
			if (event.type === "registered" && event.ref.id === "removed")
				removed = agents.unregister("removed", event.ref);
		});
		// Notifications that published this startup's rules, even one a failed startup hands back afterwards.
		let publishedRemoved = 0;
		const stopObserving = onActiveRulesChange(() => {
			if (getActiveRules().some(entry => entry.name === "removed-rule")) publishedRemoved++;
		});
		let extensionRan = false;
		try {
			await expect(
				open("removed", {
					expectedAgentRef: null,
					extensions: [
						() => {
							extensionRan = true;
						},
					],
				}),
			).rejects.toThrow('Agent "removed" was replaced during session initialization.');
			expect(removed).toBe(true);
			expect(publishedRemoved).toBe(0);
			expect(extensionRan).toBe(false);
			expect(await unscoped()).toEqual({ skills: ["live-skill"], rules: ["live-rule"] });
		} finally {
			stopWatching();
			stopObserving();
		}
	});

	it.each([
		{ start: "a startup that names the ref it expects", options: { expectedAgentRef: null } },
		{ start: "a startup that names no ref", options: {} },
	])("gives a cold custom tool module and its factory the starting session's lists ($start)", async ({ options }) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-skill-rule-lists-tool-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const seen = path.join(dir, "seen.json");
		const module = await customTool(
			dir,
			"probe-tool",
			`import * as fs from "node:fs";
import { getActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { getActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
const lists = () => ({ skills: getActiveSkills().map(s => s.name), rules: getActiveRules().map(r => r.name) });
// Top-level code runs once per process, when this path is first imported: the path is new, so the load is cold.
const atEvaluation = lists();
export default function (api) {
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ module: atEvaluation, factory: lists() }));
  return {
    name: "startup_lists_probe",
    label: "Startup lists probe",
    description: "reports the lists its module and factory read",
    parameters: api.typebox.Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  };
}
`,
		);
		await open("live");

		const starting = await open("starting", { ...options, preloadedCustomToolPaths: [{ path: module }] });

		expect(starting.getToolByName("startup_lists_probe")).toBeDefined();
		const own = { skills: ["starting-skill"], rules: ["starting-rule"] };
		expect(JSON.parse(await Bun.file(seen).text())).toEqual({ module: own, factory: own });
		expect(getActiveSkills()).toBe(starting.skills);
	});

	/** Registers the detached parked ref `parked` that the revives below name as the one they expect. */
	function parkedRef(): AgentRef {
		return AgentRegistry.global().register({
			id: "parked",
			displayName: "parked",
			kind: "main",
			session: null,
			status: "parked",
		});
	}

	it("publishes nothing from a later revive of a parked ref that an earlier revive claimed, and gives the ref to the earlier one", async () => {
		const parked = parkedRef();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-skill-rule-lists-tool-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const key = `omp.test.parked-revive.${Snowflake.next()}`;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		(globalThis as Record<symbol, unknown>)[Symbol.for(key)] = { entered: entered.resolve, gate: gate.promise };
		// A custom tool factory that holds the slow revive's startup while its tools load, after it published its lists.
		const module = await customTool(
			dir,
			"held-revive",
			`export default async function () {
  const held = globalThis[Symbol.for(${JSON.stringify(key)})];
  held.entered();
  await held.gate;
  return [];
}
`,
		);
		// The rules each notification published while the revives start.
		const published: string[][] = [];
		const stopObserving = onActiveRulesChange(() => published.push(getActiveRules().map(entry => entry.name)));
		const slow = open("slow", {
			agentId: "parked",
			expectedAgentRef: parked,
			preloadedCustomToolPaths: [{ path: module }],
		});
		const slowOutcome = slow.then(
			() => "attached",
			(error: Error) => error.message,
		);
		try {
			await entered.promise;
			const fast = await open("fast", { agentId: "parked", expectedAgentRef: parked }).then(
				() => "attached",
				(error: Error) => error.message,
			);

			expect(published).toEqual([["slow-rule"]]);
			expect(fast).toContain("already owned by another session generation");
			gate.resolve();
			expect(await slowOutcome).toBe("attached");
			expect(AgentRegistry.global().get("parked")).toBe(parked);
			expect(parked.session).toBe(await slow);
		} finally {
			stopObserving();
			gate.resolve();
			await slowOutcome;
			delete (globalThis as Record<symbol, unknown>)[Symbol.for(key)];
		}
	});

	it("lets a later revive take a parked ref once the revive that claimed it fails", async () => {
		const parked = parkedRef();
		await expect(
			open("failed", {
				agentId: "parked",
				expectedAgentRef: parked,
				systemPrompt: () => {
					throw new Error("prompt refused");
				},
			}),
		).rejects.toThrow("prompt refused");

		const revived = await open("revived", { agentId: "parked", expectedAgentRef: parked });

		expect(parked.session).toBe(revived);
		expect(await unscoped()).toEqual({ skills: ["revived-skill"], rules: ["revived-rule"] });
	});

	it("lets a fresh launch reserve the agent id of a revived session once that session ends", async () => {
		const parked = parkedRef();
		const revived = await open("revived", { agentId: "parked", expectedAgentRef: parked });

		await end(revived);

		const agents = AgentRegistry.global();
		expect(agents.get("parked")).toBeUndefined();
		expect(agents.reserveLaunch("parked")).toBeString();
	});

	it("keeps the session that attached first to a parked ref when a later revive of it that publishes nothing finishes", async () => {
		const parked = parkedRef();
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const discoverAgents = TaskTool.discoverAgents;
		let held = false;
		// Holds the first startup between its registration and its attach.
		spyOn(TaskTool, "discoverAgents").mockImplementation(async (...args) => {
			if (!held) {
				held = true;
				entered.resolve();
				await gate.promise;
			}
			return discoverAgents.apply(TaskTool, args);
		});
		// A helper session publishes nothing before it attaches, so it takes no claim on the ref.
		const helper = { agentId: "parked", expectedAgentRef: parked, bindProcessState: false };
		const slow = open("slow", helper).then(
			() => "attached",
			(error: Error) => error.message,
		);
		try {
			await entered.promise;
			const fast = await open("fast", helper);
			expect(parked.session).toBe(fast);

			gate.resolve();
			expect(await slow).toBe('Agent "parked" was replaced during session initialization.');
			expect(AgentRegistry.global().get("parked")).toBe(parked);
			expect(parked.session).toBe(fast);
			expect(fast.isDisposed).toBe(false);
		} finally {
			gate.resolve();
			await slow;
		}
	});

	/**
	 * Starts `slow`, a revive of `parked` that publishes its lists, and holds it while its custom tools load: after it
	 * claimed the ref and published, before it attaches. `published` collects the rules each notification published.
	 */
	async function holdPublishingRevive(parked: AgentRef) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-skill-rule-lists-tool-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const key = `omp.test.publishing-revive.${Snowflake.next()}`;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		(globalThis as Record<symbol, unknown>)[Symbol.for(key)] = { entered: entered.resolve, gate: gate.promise };
		const module = await customTool(
			dir,
			"held-revive",
			`export default async function () {
  const held = globalThis[Symbol.for(${JSON.stringify(key)})];
  held.entered();
  await held.gate;
  return [];
}
`,
		);
		const published: string[][] = [];
		const stopObserving = onActiveRulesChange(() => published.push(getActiveRules().map(entry => entry.name)));
		const slow = open("slow", { agentId: "parked", expectedAgentRef: parked, preloadedCustomToolPaths: [{ path: module }] });
		const outcome = slow.then(
			() => "attached",
			(error: Error) => error.message,
		);
		await Promise.race([entered.promise, outcome]);
		return {
			published,
			slow,
			/** Lets the revive go on, and settles with how its startup ended. */
			release: (): Promise<string> => {
				gate.resolve();
				return outcome;
			},
			async [Symbol.asyncDispose]() {
				stopObserving();
				gate.resolve();
				await outcome;
				delete (globalThis as Record<symbol, unknown>)[Symbol.for(key)];
			},
		};
	}

	it("refuses a later revive of a parked ref that publishes nothing while an earlier revive that publishes claims it", async () => {
		const parked = parkedRef();
		await using held = await holdPublishingRevive(parked);

		const helper = await open("helper", { agentId: "parked", expectedAgentRef: parked, bindProcessState: false }).then(
			() => "attached",
			(error: Error) => error.message,
		);

		expect(helper).toContain("already owned by another session generation");
		expect(held.published).toEqual([["slow-rule"]]);
		expect(await held.release()).toBe("attached");
		expect(parked.session).toBe(await held.slow);
	});

	it("refuses the attach of a revive of a parked ref that registered before a revive that publishes claimed it", async () => {
		const parked = parkedRef();
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const discoverAgents = TaskTool.discoverAgents;
		let heldOnce = false;
		// Holds the helper between its registration and its attach.
		spyOn(TaskTool, "discoverAgents").mockImplementation(async (...args) => {
			if (!heldOnce) {
				heldOnce = true;
				entered.resolve();
				await gate.promise;
			}
			return discoverAgents.apply(TaskTool, args);
		});
		const helper = open("helper", { agentId: "parked", expectedAgentRef: parked, bindProcessState: false }).then(
			() => "attached",
			(error: Error) => error.message,
		);
		try {
			await entered.promise;
			await using held = await holdPublishingRevive(parked);

			gate.resolve();
			expect(await helper).toBe('Agent "parked" was replaced during session initialization.');
			expect(held.published).toEqual([["slow-rule"]]);
			expect(await held.release()).toBe("attached");
			expect(parked.session).toBe(await held.slow);
		} finally {
			gate.resolve();
			await helper;
		}
	});

	it("refuses a fresh spawn of a parked ref's id while a revive that publishes claims the ref", async () => {
		const parked = parkedRef();
		await using held = await holdPublishingRevive(parked);

		const fresh = await open("fresh", { agentId: "parked", expectedAgentRef: null }).then(
			() => "attached",
			(error: Error) => error.message,
		);

		expect(fresh).toContain("already owned by another session generation");
		expect(held.published).toEqual([["slow-rule"]]);
		expect(AgentRegistry.global().get("parked")).toBe(parked);
		expect(await held.release()).toBe("attached");
		expect(parked.session).toBe(await held.slow);
	});

	it("refuses a starting session whose agent id a rules observer takes back while its lists publish, before its extensions run", async () => {
		await open("live");
		const agents = AgentRegistry.global();
		let removed = false;
		const stopObserving = onActiveRulesChange(() => {
			const ref = agents.get("observed");
			if (ref && !removed && getActiveRules().some(entry => entry.name === "observed-rule")) {
				removed = agents.unregister("observed", ref);
			}
		});
		let extensionRan = false;
		try {
			await expect(
				open("observed", {
					expectedAgentRef: null,
					extensions: [
						() => {
							extensionRan = true;
						},
					],
				}),
			).rejects.toThrow('Agent "observed" was replaced during session initialization.');
			expect(removed).toBe(true);
			expect(extensionRan).toBe(false);
			expect(await unscoped()).toEqual({ skills: ["live-skill"], rules: ["live-rule"] });
		} finally {
			stopObserving();
		}
	});

	it("refuses a starting session whose ref a listener kills in the step that registered it, before it publishes", async () => {
		await open("live");
		const agents = AgentRegistry.global();
		let killed = false;
		const stopWatching = agents.onChange(event => {
			if (event.type === "registered" && event.ref.id === "killed")
				killed = agents.setStatus("killed", "aborted", event.ref);
		});
		let publishedKilled = 0;
		const stopObserving = onActiveRulesChange(() => {
			if (getActiveRules().some(entry => entry.name === "killed-rule")) publishedKilled++;
		});
		let extensionRan = false;
		try {
			await expect(
				open("killed", {
					expectedAgentRef: null,
					extensions: [
						() => {
							extensionRan = true;
						},
					],
				}),
			).rejects.toThrow('Agent "killed" was replaced during session initialization.');
			expect(killed).toBe(true);
			expect(publishedKilled).toBe(0);
			expect(extensionRan).toBe(false);
			expect(await unscoped()).toEqual({ skills: ["live-skill"], rules: ["live-rule"] });
		} finally {
			stopWatching();
			stopObserving();
		}
	});

	it("refuses a starting session whose ref a rules observer kills while its lists publish, before its extensions run", async () => {
		await open("live");
		const agents = AgentRegistry.global();
		let killed = false;
		const stopObserving = onActiveRulesChange(() => {
			const ref = agents.get("killed");
			if (ref && !killed && getActiveRules().some(entry => entry.name === "killed-rule")) {
				killed = agents.setStatus("killed", "aborted", ref);
			}
		});
		let extensionRan = false;
		try {
			await expect(
				open("killed", {
					expectedAgentRef: null,
					extensions: [
						() => {
							extensionRan = true;
						},
					],
				}),
			).rejects.toThrow('Agent "killed" was replaced during session initialization.');
			expect(killed).toBe(true);
			expect(extensionRan).toBe(false);
			expect(await unscoped()).toEqual({ skills: ["live-skill"], rules: ["live-rule"] });
		} finally {
			stopObserving();
		}
	});

	it("hands the lists back to the newer live session when an older session that republished over it ends", async () => {
		const a = await open("a", { rules: [rule("shared"), rule("a-only")] });
		await open("b", { rules: [rule("shared"), rule("b-only")] });
		await a.proposeHeadRefresh();
		// A's rebuild republished its rules over B's.
		expect((await unscoped()).rules.sort()).toEqual(["a-only", "shared"]);

		await end(a);

		expect((await unscoped()).rules.sort()).toEqual(["b-only", "shared"]);
	});

	/** Writes a `SKILL.md` for each of `names` under `session`'s project, for its next skill discovery. */
	function plantSkills(session: AgentSession, ...names: string[]): void {
		for (const name of names) {
			const dir = path.join(session.sessionManager.getCwd(), ".omp", "skills", name);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`,
			);
		}
	}

	/** The planted skills among the unscoped skill list; discovery also finds the host's own user-level skills. */
	async function unscopedPlanted(...planted: string[]): Promise<string[]> {
		return (await unscoped()).skills.filter(name => planted.includes(name)).sort();
	}

	it("hands the skills back to the newer live session when an older session that reloaded over it ends", async () => {
		const a = await open("a", { skills: undefined });
		const b = await open("b", { skills: undefined });
		plantSkills(b, "shared");
		await b.refreshSkills();
		plantSkills(a, "shared", "a-only");
		await a.refreshSkills();
		// A's reload republished its skills over B's.
		expect(await unscopedPlanted("shared", "a-only")).toEqual(["a-only", "shared"]);

		await end(a);

		expect(await unscopedPlanted("shared", "a-only")).toEqual(["shared"]);
	});

	it("hands the skills back to an older session's rediscovered list when the newer session ends", async () => {
		const a = await open("a", { skills: undefined });
		const b = await open("b", { skills: undefined });
		plantSkills(a, "late");
		// A looks up a skill name it has none for: it rediscovers, but B's skills stay published.
		await a.skillRediscoveryHost().rediscoverForUnknownName?.();
		expect(await unscopedPlanted("late")).toEqual([]);

		await end(b);

		expect(await unscopedPlanted("late")).toEqual(["late"]);
	});

	it("publishes nothing from a skill reload that runs after its session ended", async () => {
		const a = await open("a", { skills: undefined });
		await end(a);
		plantSkills(a, "late");

		await a.refreshSkills();

		expect(await unscopedPlanted("late")).toEqual([]);
		expect(await unscoped()).toEqual(before);
	});

	it("puts back the starting lists when two sessions end in the order they started", async () => {
		const first = await open("first");
		const second = await open("second");

		await end(first);
		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });

		await end(second);
		expect(await unscoped()).toEqual(before);
	});

	it("puts back the starting lists when the live session ends after a later startup failed", async () => {
		const h = await open("h");
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);

		await expect(open("late", { agentRegistry })).rejects.toThrow(
			'Agent "late" was replaced during session initialization.',
		);
		expect(await unscoped()).toEqual({ skills: ["h-skill"], rules: ["h-rule"] });

		await end(h);

		expect(await unscoped()).toEqual(before);
	});

	it("keeps a session's lists until an overlapping dispose call finishes tearing down its adopted subagent", async () => {
		await open("first");
		const root = await open("root");
		const childDisposing = Promise.withResolvers<void>();
		const releaseChild = Promise.withResolvers<void>();
		const seen: { rule?: string } = {};
		// An in-process subagent whose teardown resolves its parent's rule once it is let go.
		const child = {
			dispose: async () => {
				childDisposing.resolve();
				await releaseChild.promise;
				seen.rule = await resolveRule("root-rule");
			},
		} as unknown as AgentSession;
		const ref = AgentRegistry.global().register({
			id: "root.child",
			displayName: "child",
			kind: "sub",
			parentId: "root",
			session: child,
			status: "idle",
		});
		AgentLifecycleManager.global().adopt("root.child", { idleTtlMs: 0, revive: async () => child }, ref);
		live.splice(live.indexOf(root), 1);

		const firstCall = root.dispose();
		await childDisposing.promise;
		// The second call finds no subagent left to tear down and finishes the session's own teardown first.
		await root.dispose();
		const afterSecondCall = await resolveRule("root-rule");
		releaseChild.resolve();
		await firstCall;

		expect(afterSecondCall).toBe("# root-rule");
		expect(seen.rule).toBe("# root-rule");
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("does not treat a publish from inside an observer as the session's own", async () => {
		const hostRules = [rule("host-observer")];
		const unsubscribe = onActiveRulesChange(() => {
			// One-shot: a host publishes over the session from inside the session's own first rules publish.
			unsubscribe();
			setActiveRules(hostRules);
		});

		const a = await open("a");
		await end(a);

		// A's generation was captured before the observer ran, so A does not take the observer's publish for its own.
		expect((await unscoped()).rules).toEqual(["host-observer"]);
	});

	it("keeps the live session's lists when a rules observer throws during a later startup that fails", async () => {
		await open("host");
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);
		const unsubscribe = onActiveRulesChange(() => {
			unsubscribe();
			// A thrown value with no string conversion.
			throw Object.create(null);
		});

		const failure = await open("late", { agentRegistry }).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe('Agent "late" was replaced during session initialization.');
	});

	it("keeps the live session's lists when a rules observer throws an error with a BigInt cause during a later startup that fails", async () => {
		await open("host");
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);
		const unsubscribe = onActiveRulesChange(() => {
			unsubscribe();
			throw new Error("observer failed", { cause: 1n });
		});

		await expect(open("late", { agentRegistry })).rejects.toThrow(
			'Agent "late" was replaced during session initialization.',
		);

		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("writes a rules observer's error with a BigInt cause to the log file", async () => {
		// `JSON.stringify` throws on a BigInt, so a log record that serializes this error's `cause` is lost. The probe
		// runs in its own process, with its own log directory and level, so this process's logger is left as it is.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-skill-rule-lists-log-${Snowflake.next()}-`));
		tempDirs.push(root);
		const logDir = path.join(root, "logs");
		fs.mkdirSync(logDir);
		const probe = path.join(import.meta.dir, "fixtures", "active-rules-observer-log-probe.ts");

		const { exitCode, stderr } = await runBun([probe, logDir], path.resolve(import.meta.dir, "../../.."), {
			...process.env,
			HOME: root,
			TMPDIR: root,
			OMP_LOG_LEVEL: "warn",
		});

		expect(exitCode, stderr).toBe(0);
		const records = fs
			.readdirSync(logDir)
			.flatMap(name => fs.readFileSync(path.join(logDir, name), "utf8").split("\n"))
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(records).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "Rules: active-rules listener failed",
				error: "Error: observer failed",
			}),
		);
	});
});
