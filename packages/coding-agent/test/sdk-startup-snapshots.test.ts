/**
 * What `skill://` and `rule://` resolve to while a top-level session starts, and who holds its agent id.
 *
 * A top-level startup that names the ref it expects (`expectedAgentRef`) can be refused its id. It takes the id
 * before its custom tools load and publishes its skill and rule lists in that same step, so its custom tool modules
 * and factories read its own lists and a refused startup leaves the live session's lists published. Two such startups
 * can reuse one parked ref, and only the first to attach keeps it. A startup that names no expected ref replaces
 * whatever holds the id and is never refused; it takes the id late, so a failure before then leaves the live session
 * registered, the startup that finishes last holds the id, and it builds its system prompt in the step that took it.
 */
import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	getActiveRules,
	onActiveRulesChange,
	type Rule,
	resetActiveRulesForTests,
} from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { getActiveSkills, resetActiveSkillsForTests, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function skill(name: string): Skill {
	return { name, description: name, filePath: `/skills/${name}/SKILL.md`, baseDir: `/skills/${name}`, source: "test" };
}

function rule(name: string): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content: `# ${name}`,
		description: name,
		_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
	};
}

function modelRegistry(): ModelRegistry {
	const registry = new ModelRegistry(createInMemoryAuthStorage());
	registry.authStorage.keys.setRuntime("openai", "test-key");
	return registry;
}

describe("a starting session's skill and rule snapshots", () => {
	const registry = modelRegistry();
	const dirs: TempDir[] = [];
	const sessions: AgentSession[] = [];
	afterEach(async () => {
		for (const session of sessions.splice(0)) if (!session.isDisposed) await session.dispose();
		resetActiveSkillsForTests();
		resetActiveRulesForTests();
	});
	afterAll(() => {
		for (const dir of dirs.splice(0)) dir.removeSync();
		registry.authStorage.close();
	});

	/**
	 * A real top-level SDK session over `extension`, under `agentId` (`Main` by default). It names the ref it expects
	 * (`expected`, else `null`: the id must be free) unless `unguarded`, which takes the id from whatever holds it.
	 */
	async function start(options: {
		agentId?: string;
		unguarded?: boolean;
		expected?: AgentRef;
		skills: Skill[];
		rules: Rule[];
		extension?: ExtensionFactory;
		customToolPath?: string;
		modelRegistry?: ModelRegistry;
	}): Promise<AgentSession> {
		const dir = TempDir.createSync("@omp-startup-snapshots-");
		dirs.push(dir);
		await Settings.init({ inMemory: true, cwd: dir.path() });
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: options.modelRegistry ?? registry,
			model: getBundledModel("openai", "gpt-4o-mini"),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			disableExtensionDiscovery: true,
			extensions: options.extension ? [options.extension] : [],
			skills: options.skills,
			rules: options.rules,
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			preloadedCustomToolPaths: options.customToolPath ? [{ path: options.customToolPath }] : [],
			enableMCP: false,
			enableLsp: false,
			cacheWarming: false,
			workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			agentId: options.agentId,
			...(options.unguarded ? {} : { expectedAgentRef: options.expected ?? null }),
		});
		sessions.push(session);
		return session;
	}

	/** A custom tool module at a new path, so its first import in this process is cold. */
	async function customTool(name: string, body: string): Promise<string> {
		const dir = TempDir.createSync("@omp-startup-tool-");
		dirs.push(dir);
		const module = dir.join(`${name}.ts`);
		await Bun.write(module, body);
		return module;
	}

	it.each([
		["guarded", false],
		["unguarded", true],
	] as const)(
		"gives a cold custom tool module and its factory the starting session's lists (%s start)",
		async (_, unguarded) => {
			const seenDir = TempDir.createSync("@omp-startup-seen-");
			dirs.push(seenDir);
			const seen = seenDir.join("seen.json");
			const module = await customTool(
				"probe-tool",
				`import * as fs from "node:fs";
import { getActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { getActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
const lists = () => ({ skills: getActiveSkills().map(s => s.name), rules: getActiveRules().map(r => r.name) });
// Top-level code runs once per process, when this path is first imported: this test's path is new, so the load is cold.
const atEvaluation = lists();
export default function (api) {
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ module: atEvaluation, factory: lists() }));
  return {
    name: "startup_snapshot_probe",
    label: "Startup snapshot probe",
    description: "reports the lists its module and factory read",
    parameters: api.typebox.Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  };
}
`,
			);
			// A live session holds `Main` and has published its own lists when a second top-level session, under its own
			// id, starts and loads its custom tools.
			const live = await start({ skills: [skill("live-skill")], rules: [rule("live-rule")] });
			expect(getActiveSkills()).toBe(live.skills);

			const starting = await start({
				agentId: "Starting",
				unguarded,
				skills: [skill("starting-skill")],
				rules: [rule("starting-rule")],
				customToolPath: module,
			});
			expect(starting.getToolByName("startup_snapshot_probe")).toBeDefined();
			const own = { skills: ["starting-skill"], rules: ["starting-rule"] };
			expect(JSON.parse(await Bun.file(seen).text())).toEqual({ module: own, factory: own });
			expect(getActiveSkills()).toBe(starting.skills);
		},
	);

	it("leaves the live session's lists published when a late startup is refused Main", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const refused = start({
			skills: [skill("refused-skill")],
			rules: [rule("refused-rule")],
			extension: async () => {
				entered.resolve();
				await gate.promise;
			},
		}).then(
			() => "took Main",
			(error: Error) => error.message,
		);
		await entered.promise;

		const live = await start({ skills: [skill("live-skill")], rules: [rule("live-rule")] });
		const changes: number[] = [];
		const unsubscribe = onActiveRulesChange(() => changes.push(changes.length));
		try {
			gate.resolve();
			expect(await refused).toContain("already owned by another session generation");
			expect(getActiveSkills()).toBe(live.skills);
			expect((await new SkillProtocolHandler().complete()).map(entry => entry.value)).toEqual(["live-skill"]);
			// The refused startup replaces no rule snapshot, so it notifies no observer of one.
			expect(changes).toEqual([]);
		} finally {
			unsubscribe();
			gate.resolve();
		}
	});

	it("publishes a startup's lists only while it holds its id", async () => {
		const agents = AgentRegistry.global();
		let taken: AgentRef | undefined;
		const stopWatching = agents.onChange(event => {
			if (event.type !== "registered" || event.ref.id !== MAIN_AGENT_ID || taken) return;
			taken = event.ref;
			// Another session takes the id back as soon as anything else runs.
			queueMicrotask(() => agents.unregister(MAIN_AGENT_ID, event.ref));
		});
		// Whether the startup held its id at each notification that published its rules. A notification that hands
		// the snapshots back to an earlier list once the startup fails publishes another list, and is not counted.
		const heldAtPublication: boolean[] = [];
		const stopObserving = onActiveRulesChange(() => {
			if (getActiveRules().some(published => published.name === "lost-rule")) {
				heldAtPublication.push(taken !== undefined && agents.get(MAIN_AGENT_ID) === taken);
			}
		});
		try {
			const outcome = await start({ skills: [skill("lost-skill")], rules: [rule("lost-rule")] }).then(
				() => "started",
				(error: Error) => error.message,
			);
			expect(heldAtPublication).toEqual([true]);
			expect(outcome).toContain("was replaced during session initialization");
		} finally {
			stopWatching();
			stopObserving();
		}
	});

	it("publishes nothing when a registered listener takes the id back in the step that registered it", async () => {
		const agents = AgentRegistry.global();
		const live = await start({ agentId: "LiveElsewhere", skills: [skill("live-skill")], rules: [rule("live-rule")] });
		let removed = false;
		const stopWatching = agents.onChange(event => {
			if (event.type === "registered" && event.ref.id === MAIN_AGENT_ID) {
				removed = agents.unregister(MAIN_AGENT_ID, event.ref);
			}
		});
		// Notifications that published this startup's rules, even ones a failed startup hands back afterwards.
		let publishedRemoved = 0;
		const stopObserving = onActiveRulesChange(() => {
			if (getActiveRules().some(published => published.name === "removed-rule")) publishedRemoved++;
		});
		try {
			await expect(start({ skills: [skill("removed-skill")], rules: [rule("removed-rule")] })).rejects.toThrow(
				"was replaced during session initialization",
			);
			expect(removed).toBe(true);
			expect(publishedRemoved).toBe(0);
			expect(getActiveSkills()).toBe(live.skills);
			expect(getActiveRules().map(published => published.name)).toEqual(["live-rule"]);
		} finally {
			stopWatching();
			stopObserving();
		}
	});

	it("keeps the session that attached first to a parked ref when a later revive of it finishes", async () => {
		const agents = AgentRegistry.global();
		const id = "ParkedTwice";
		const parked = agents.register({ id, displayName: id, kind: "main", session: null, status: "parked" });
		const key = `omp.test.parked-revive.${crypto.randomUUID()}`;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		(globalThis as Record<symbol, unknown>)[Symbol.for(key)] = { entered: entered.resolve, gate: gate.promise };
		const module = await customTool(
			"held-revive",
			`export default async function () {
  const held = globalThis[Symbol.for(${JSON.stringify(key)})];
  held.entered();
  await held.gate;
  return [];
}
`,
		);
		const slow = start({ agentId: id, expected: parked, customToolPath: module, skills: [], rules: [] }).then(
			() => "attached",
			(error: Error) => error.message,
		);
		try {
			await entered.promise;
			const fast = await start({ agentId: id, expected: parked, skills: [], rules: [] });
			expect(agents.get(id)?.session).toBe(fast);

			gate.resolve();
			// Refused where it reuses the ref when the other revive attached first, else where it attaches.
			expect(await slow).toMatch(
				/already owned by another session generation|was replaced during session initialization/,
			);
			expect(agents.get(id)).toBe(parked);
			expect(parked.session).toBe(fast);
			expect(fast.isDisposed).toBe(false);
		} finally {
			gate.resolve();
			await slow;
			delete (globalThis as Record<symbol, unknown>)[Symbol.for(key)];
			agents.unregister(id, parked);
		}
	});

	it("builds an unguarded startup's system prompt in the step that registered it", async () => {
		const order: string[] = [];
		const time = logger.time.bind(logger);
		const observeTime = spyOn(logger, "time").mockImplementation(((label: string, ...args: unknown[]) => {
			if (label === "buildSystemPrompt") order.push("prompt");
			return Reflect.apply(time, logger, [label, ...args]);
		}) as typeof logger.time);
		const stopWatching = AgentRegistry.global().onChange(event => {
			if (event.type !== "registered" || event.ref.id !== MAIN_AGENT_ID) return;
			order.push("registered");
			queueMicrotask(() => order.push("work queued at registration"));
		});
		try {
			await start({ unguarded: true, skills: [], rules: [] });
			expect(order).toEqual(["registered", "prompt", "work queued at registration"]);
		} finally {
			stopWatching();
			observeTime.mockRestore();
		}
	});

	it("leaves the live Main registered when an unguarded startup fails after its custom tools load", async () => {
		const live = await start({ skills: [skill("live-skill")], rules: [rule("live-rule")] });
		const liveRef = AgentRegistry.global().get(MAIN_AGENT_ID);
		expect(liveRef?.session).toBe(live);

		// Its own model registry, so nothing else consumes the failure: model selection follows the custom tool load.
		const failing = modelRegistry();
		spyOn(failing, "refreshRuntimeProviders").mockRejectedValue(new Error("startup failed after its custom tools"));
		try {
			await expect(
				start({
					unguarded: true,
					skills: [skill("failed-skill")],
					rules: [rule("failed-rule")],
					modelRegistry: failing,
				}),
			).rejects.toThrow("startup failed after its custom tools");
		} finally {
			failing.authStorage.close();
		}
		expect(AgentRegistry.global().get(MAIN_AGENT_ID)).toBe(liveRef);
		expect(liveRef?.session).toBe(live);
	});

	it("gives Main to the unguarded startup that finishes last", async () => {
		const key = `omp.test.held-tool.${crypto.randomUUID()}`;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		(globalThis as Record<symbol, unknown>)[Symbol.for(key)] = { entered: entered.resolve, gate: gate.promise };
		const module = await customTool(
			"held-tool",
			`export default async function (api) {
  const held = globalThis[Symbol.for(${JSON.stringify(key)})];
  held.entered();
  await held.gate;
  return {
    name: "held_tool",
    label: "Held tool",
    description: "holds its session's startup in its factory",
    parameters: api.typebox.Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  };
}
`,
		);
		try {
			const first = start({
				unguarded: true,
				skills: [skill("first-skill")],
				rules: [rule("first-rule")],
				customToolPath: module,
			});
			await entered.promise;
			const second = await start({ unguarded: true, skills: [skill("second-skill")], rules: [rule("second-rule")] });
			expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(second);

			gate.resolve();
			const firstSession = await first;
			expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(firstSession);
		} finally {
			gate.resolve();
			delete (globalThis as Record<symbol, unknown>)[Symbol.for(key)];
		}
	});
});
