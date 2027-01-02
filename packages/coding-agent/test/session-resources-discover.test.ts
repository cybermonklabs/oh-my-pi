/**
 * The folders extensions answer to `resources_discover` with reach the session's skills: at its start, on a reload, in a
 * subagent that got its parent's list, and before any turn a handler starts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as discoveryHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { ExtensionError } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import * as skillsModule from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession, AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { ExtensionSessionKit, type ExtensionSessionOptions } from "./helpers/extension-session-kit";

let kit: ExtensionSessionKit;
let root = "";
/** The folder the extensions under test return, and where most cases put its skills. */
let contributed = "";
const writeSkill: ExtensionSessionKit["writeSkill"] = (...args) => kit.writeSkill(...args);

beforeEach(async () => {
	kit = await ExtensionSessionKit.create();
	({ root, contributed } = kit);
});

afterEach(async () => {
	await kit[Symbol.asyncDispose]();
});

/** A skill as a subagent inherits it, with no file behind it. */
function inheritedSkill(name: string, source: string, description = "Inherited from the parent."): Skill {
	const baseDir = path.join(root, "inherited", name);
	return { name, description, filePath: path.join(baseDir, "SKILL.md"), baseDir, source };
}

/** A session over one extension with factory body `extension`, after the startup print, RPC and subagents give it. */
async function start(extension: string, options?: ExtensionSessionOptions): Promise<AgentSession> {
	const started = await kit.build(extension, options);
	const runtimeErrors: ExtensionError[] = [];
	await initializeExtensions(started, {
		reportSendError: () => {},
		reportRuntimeError: error => runtimeErrors.push(error),
	});
	expect(runtimeErrors).toEqual([]);
	return started;
}

/** What a spawner passes with the parent's list: fixed, open to what the subagent's own extensions contribute. */
const inherits = (...skills: Skill[]): Partial<AgentSessionConfig> => ({
	skills,
	skillsReloadable: false,
	mergeDiscoveredSkillPaths: true,
});

const skillNames = (target: AgentSession): string[] => target.skills.map(skill => skill.name);
const answered = (target: AgentSession): boolean =>
	target.messages.some(
		message =>
			message.role === "assistant" && message.content.some(part => part.type === "text" && part.text === "ack"),
	);

describe("a session that discovers its own skills", () => {
	it("asks after session_start, and again on a reload", async () => {
		await writeSkill(contributed, "startup-skill", "Contributed at startup.");
		const marker = path.join(root, "session-started.marker");
		const started = await start(`
			pi.on("session_start", () => fs.writeFileSync(${JSON.stringify(marker)}, "started"));
			pi.on("resources_discover", () =>
				fs.existsSync(${JSON.stringify(marker)}) ? { skillPaths: [${JSON.stringify(contributed)}] } : undefined);`);
		expect(skillNames(started)).toContain("startup-skill");

		await started.refreshSkills({ rediscover: true });
		expect(skillNames(started)).toContain("startup-skill");
	});

	it("keeps the contributed skills on an ordinary rescan without asking again", async () => {
		await writeSkill(contributed, "startup-skill", "Contributed at startup.");
		const reloads = path.join(root, "reloads.log");
		await Bun.write(reloads, "");
		const started = await start(`pi.on("resources_discover", event => {
			if (event.reason === "reload") fs.appendFileSync(${JSON.stringify(reloads)}, "reload\\n");
			return { skillPaths: [${JSON.stringify(contributed)}] };
		});`);

		await started.refreshSkills();
		expect(await Bun.file(reloads).text()).toBe("");
		expect(skillNames(started)).toContain("startup-skill");

		await started.refreshSkills({ rediscover: true });
		expect(await Bun.file(reloads).text()).toBe("reload\n");
	});

	it("asks for the new working directory when that changes", async () => {
		const projectA = path.join(root, "a");
		const projectB = path.join(root, "b");
		await writeSkill(path.join(projectA, "skills"), "skill-from-a", "Contributed for a.");
		await writeSkill(path.join(projectB, "skills"), "skill-from-b", "Contributed for b.");
		const started = await start(`pi.on("resources_discover", event => ({ skillPaths: [event.cwd + "/skills"] }));`, {
			cwd: projectA,
		});
		expect(skillNames(started)).toContain("skill-from-a");

		// What `/move` and a resume from another project run.
		started.sessionManager.setCwdWithoutRelocation(projectB);
		await started.refreshSkillsAndCommands();
		expect(skillNames(started)).toContain("skill-from-b");
		expect(skillNames(started)).not.toContain("skill-from-a");
	});

	it("keeps the contributed skills after a skill:// read of a name the session has no skill for", async () => {
		await writeSkill(contributed, "startup-skill", "Contributed at startup.");
		const started = await start(kit.returnsContributed);
		const skills = started.skills;
		const rediscoveries = vi.spyOn(discoveryHelpers, "clearPluginRootsAndCaches");
		const toolSession = { skills, skillRediscoveryHost: () => started.skillRediscoveryHost() };
		const context = { skills, session: toolSession as unknown as ToolSession };

		await expect(
			new SkillProtocolHandler().resolve(parseInternalUrl("skill://no-such-skill-zz"), context),
		).rejects.toThrow("Unknown skill: no-such-skill-zz");

		// The miss rediscovered once and found nothing new, so the list (and the prompt built from it) stays.
		expect(rediscoveries).toHaveBeenCalledTimes(1);
		expect(skillNames(started)).toContain("startup-skill");
		expect(started.skills).toBe(skills);
	});

	it("review core 8: keeps the last round's folders when the session asking for a reload stops being selected during it", async () => {
		await writeSkill(contributed, "startup-skill", "Contributed at startup.");
		const stale = path.join(root, "stale");
		await writeSkill(stale, "stale-skill", "Answered after the selection moved.");
		const moved = path.join(root, "selection-moved.marker");
		const started = await start(`pi.on("resources_discover", event => {
			if (event.reason !== "reload") return { skillPaths: [${JSON.stringify(contributed)}] };
			fs.writeFileSync(${JSON.stringify(moved)}, "moved");
			return { skillPaths: [${JSON.stringify(stale)}] };
		});`);
		expect(skillNames(started)).toContain("startup-skill");

		await started.refreshSkills({ rediscover: true, isCurrent: () => !existsSync(moved) });
		// An ordinary rescan reuses the folders of the last round the session kept.
		await started.refreshSkills();
		expect(skillNames(started)).toContain("startup-skill");
		expect(skillNames(started)).not.toContain("stale-skill");
	});
});

describe("a session with a fixed skill list", () => {
	it("still asks at the start and on a reload, and keeps its list", async () => {
		await writeSkill(contributed, "startup-skill", "Contributed at startup.");
		const reasons = path.join(root, "reasons.log");
		const started = await start(
			`pi.on("resources_discover", event => {
				fs.appendFileSync(${JSON.stringify(reasons)}, event.reason + "\\n");
				return { skillPaths: [${JSON.stringify(contributed)}] };
			});`,
			{ config: { skills: [], skillsReloadable: false } },
		);
		expect(await Bun.file(reasons).text()).toBe("startup\n");
		expect(started.skills).toEqual([]);

		await started.refreshSkills({ rediscover: true });
		expect(await Bun.file(reasons).text()).toBe("startup\nreload\n");
		expect(started.skills).toEqual([]);
	});
});

describe("a subagent with its parent's skills", () => {
	it("merges what its own extensions contribute: configured entries win, the rest is replaced, disabled skills stay out", async () => {
		await writeSkill(contributed, "task-skill", "Contributed by the subagent's extension.");
		await writeSkill(contributed, "aaa-skill", "Sorts before the inherited entries.");
		await writeSkill(contributed, "shared-skill", "Must lose to the configured one.");
		await writeSkill(contributed, "provider-skill", "Replaces the provider's.");
		await writeSkill(contributed, "ext-skill", "Replaces the parent extension's.");
		await writeSkill(contributed, "disabled-skill", "Disabled by the user.");
		const started = await start(kit.returnsContributed, {
			settings: Settings.isolated({
				"compaction.enabled": false,
				disabledExtensions: ["skill:disabled-skill"],
			}),
			config: inherits(
				inheritedSkill("shared-skill", "custom:user"),
				inheritedSkill("provider-skill", "claude:user"),
				inheritedSkill("ext-skill", "extension:user"),
			),
		});

		expect(started.skills.map(({ name, description, source }) => [name, description, source])).toEqual([
			["aaa-skill", "Sorts before the inherited entries.", "extension:user"],
			["ext-skill", "Replaces the parent extension's.", "extension:user"],
			["provider-skill", "Replaces the provider's.", "extension:user"],
			["shared-skill", "Inherited from the parent.", "custom:user"],
			["task-skill", "Contributed by the subagent's extension.", "extension:user"],
		]);
	});

	it("gets no contributed skill while skills.enabled is false", async () => {
		await writeSkill(contributed, "task-skill", "Must stay out while skills are off.");
		const marker = path.join(root, "asked.marker");
		const started = await start(
			`pi.on("resources_discover", () => {
				fs.writeFileSync(${JSON.stringify(marker)}, "asked");
				return { skillPaths: [${JSON.stringify(contributed)}] };
			});`,
			{ settings: Settings.isolated({ "compaction.enabled": false, "skills.enabled": false }), config: inherits() },
		);
		// The handler ran, so a missing skill means the merge refused it.
		expect(await Bun.file(marker).exists()).toBe(true);
		expect(started.skills).toEqual([]);

		await started.refreshSkills({ rediscover: true });
		expect(started.skills).toEqual([]);
	});

	it("lists one skill for a folder reached under two names", async () => {
		// Without a `name` line the skill takes the name of its folder, so the two links give it two names.
		const real = path.join(root, "real-skill");
		await Bun.write(path.join(real, "SKILL.md"), "---\ndescription: Reached through two links.\n---\n\nbody\n");
		const dirs = [path.join(root, "dir-a"), path.join(root, "dir-b")];
		for (const [index, dir] of dirs.entries()) {
			await fs.mkdir(dir);
			await fs.symlink(real, path.join(dir, `link-${index}`));
		}
		const started = await start(`pi.on("resources_discover", () => ({ skillPaths: ${JSON.stringify(dirs)} }));`, {
			config: inherits(),
		});
		expect(skillNames(started)).toEqual(["link-0"]);
	});

	it("takes the first contributing folder's skill of a name two folders have", async () => {
		const dirs = [path.join(root, "dir-a"), path.join(root, "dir-b")];
		await writeSkill(dirs[0]!, "dup-skill", "First folder's.");
		await writeSkill(dirs[1]!, "dup-skill", "Second folder's.");
		const started = await start(`pi.on("resources_discover", () => ({ skillPaths: ${JSON.stringify(dirs)} }));`, {
			config: inherits(inheritedSkill("dup-skill", "claude:user")),
		});
		expect(started.skills.map(skill => skill.description)).toEqual(["First folder's."]);
	});

	it("follows a reload: a new skill comes in, a withdrawn folder's drops out", async () => {
		const toggle = path.join(root, "contribute.flag");
		await Bun.write(toggle, "yes");
		await writeSkill(contributed, "first-skill", "There at startup.");
		const started = await start(
			`pi.on("resources_discover", () => ({
				skillPaths: fs.existsSync(${JSON.stringify(toggle)}) ? [${JSON.stringify(contributed)}] : [],
			}));`,
			{ config: inherits(inheritedSkill("parent-skill", "claude:user")) },
		);
		expect(skillNames(started)).toEqual(["first-skill", "parent-skill"]);

		await writeSkill(contributed, "late-skill", "Appears after startup.");
		await started.refreshSkills({ rediscover: true });
		expect(skillNames(started)).toEqual(["first-skill", "late-skill", "parent-skill"]);

		await fs.rm(toggle);
		await started.refreshSkills({ rediscover: true });
		expect(skillNames(started)).toEqual(["parent-skill"]);
	});

	it("keeps on a reload the inherited skills a stale-skill rediscovery re-pointed or dropped", async () => {
		await writeSkill(contributed, "ext-skill", "Contributed by the subagent's extension.");
		const started = await start(kit.returnsContributed, {
			config: inherits(inheritedSkill("plugin-skill", "claude:user"), inheritedSkill("gone-skill", "claude:user")),
		});
		expect(skillNames(started)).toEqual(["ext-skill", "gone-skill", "plugin-skill"]);

		// A plugin upgrade moved one inherited skill and removed the other.
		const moved = path.join(root, "plugin-v2", "plugin-skill");
		await started.skillRediscoveryHost().replaceSkills?.(
			started.skills.flatMap(skill => {
				if (skill.name === "gone-skill") return [];
				if (skill.name !== "plugin-skill") return [skill];
				return [{ ...skill, filePath: path.join(moved, "SKILL.md"), baseDir: moved }];
			}),
		);
		await started.refreshSkills({ rediscover: true });

		expect(skillNames(started)).toEqual(["ext-skill", "plugin-skill"]);
		expect(started.skills[1]?.filePath).toBe(path.join(moved, "SKILL.md"));
	});

	it("reads an inherited skill's file again when its own extension contributes that file, its hide flag included", async () => {
		const filePath = await writeSkill(contributed, "both-skill", "As the parent read it.");
		const inherited = {
			...inheritedSkill("both-skill", "extension:user"),
			filePath,
			baseDir: path.dirname(filePath),
		};
		const started = await start(kit.returnsContributed, { config: inherits(inherited) });
		expect(started.skills[0]?.hide).toBeFalsy();

		await writeSkill(contributed, "both-skill", "Edited since.", "hide: true\n");
		await started.refreshSkills({ rediscover: true });
		expect(started.skills.map(({ description, hide }) => ({ description, hide }))).toEqual([
			{ description: "Edited since.", hide: true },
		]);

		// The flag alone counts as a change too.
		await writeSkill(contributed, "both-skill", "Edited since.");
		await started.refreshSkills({ rediscover: true });
		expect(started.skills[0]?.hide).toBe(false);
	});

	it("review core 8: keeps its list when the session asking for a reload stops being selected during the merge", async () => {
		await writeSkill(contributed, "first-skill", "There at startup.");
		const started = await start(kit.returnsContributed, {
			config: inherits(inheritedSkill("parent-skill", "claude:user")),
		});
		expect(skillNames(started)).toEqual(["first-skill", "parent-skill"]);

		await writeSkill(contributed, "late-skill", "Appears after the selection moved.");
		let current = true;
		const load = skillsModule.loadSkillsFromDir;
		// The selection moves while the merge reads the contributed folder.
		const reads = vi.spyOn(skillsModule, "loadSkillsFromDir").mockImplementation(async (...args) => {
			current = false;
			return load(...args);
		});
		try {
			await started.refreshSkills({ rediscover: true, isCurrent: () => current });
		} finally {
			reads.mockRestore();
		}
		// The merge read the folder, so the selection moved during it.
		expect({ current, skills: skillNames(started) }).toEqual({
			current: false,
			skills: ["first-skill", "parent-skill"],
		});
	});
});

describe("a turn a handler starts", () => {
	it.each([
		["session_start", `pi.on("session_start", () => { pi.sendUserMessage("hello"); });`],
		["resources_discover", `pi.on("resources_discover", () => { pi.sendUserMessage("found a folder"); });`],
	])("from %s sees the contributed skills, and has ended when initializeExtensions returns", async (_event, sends) => {
		await writeSkill(contributed, "startup-skill", "Contributed at startup.");
		const turn = kit.watchFor("startup-skill");
		const started = await start(`${sends}\n${kit.returnsContributed}`, { respond: turn.respond });
		expect(turn.seen).toEqual([true]);
		expect(started.isStreaming).toBe(false);
		expect(answered(started)).toBe(true);
		// A caller can prompt at once.
		await expect(started.prompt("next")).resolves.toBe(true);
	});

	it("on a reload sees the skills that reload found", async () => {
		await writeSkill(contributed, "startup-skill", "Contributed on a reload.");
		const turn = kit.watchFor("startup-skill");
		const started = await start(
			`pi.on("resources_discover", event => {
				if (event.reason !== "reload") return undefined;
				pi.sendUserMessage("found a folder on reload");
				return { skillPaths: [${JSON.stringify(contributed)}] };
			});`,
			{ respond: turn.respond },
		);
		expect(turn.seen).toEqual([]);

		await started.refreshSkills({ rediscover: true });
		await withTimeout(turn.called, 10_000, "the reload's turn did not call the model");
		expect(turn.seen).toEqual([true]);
	});

	it("on a reload does not hold the reload up", async () => {
		const modelCalled = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const started = await start(
			`pi.on("resources_discover", event => {
				if (event.reason === "reload") pi.sendUserMessage("announcing a reload");
			});`,
			{
				respond: async () => {
					modelCalled.resolve();
					await release.promise;
					return { content: ["ack"] };
				},
			},
		);
		try {
			await withTimeout(started.refreshSkills({ rediscover: true }), 10_000, "the reload waited for its turn");
			await withTimeout(modelCalled.promise, 10_000, "the reload's turn did not start");
			expect(started.isStreaming).toBe(true);
		} finally {
			release.resolve();
		}
		await started.waitForIdle();
		expect(answered(started)).toBe(true);
	});
});

describe("a handler that fails", () => {
	it("is reported by a rubbish answer or a throw, and the others' folders stay", async () => {
		const { files, runner } = await kit.loadRunner([
			`pi.on("resources_discover", () => ({ skillPaths: "./skills", promptPaths: ["/ok/prompts", 42] }));`,
			`pi.on("resources_discover", () => { throw new Error("no folders today"); });`,
			`pi.on("resources_discover", () => ({ skillPaths: ["/contributed/skills"] }));`,
		]);
		const reported: ExtensionError[] = [];
		runner.onError(error => reported.push(error));

		const result = await runner.emitResourcesDiscover(root, "startup");

		expect(result).toEqual({
			skillPaths: [{ path: "/contributed/skills", extensionPath: files[2]! }],
			promptPaths: [{ path: "/ok/prompts", extensionPath: files[0]! }],
			themePaths: [],
		});
		expect(reported.map(({ extensionPath, event, error }) => ({ extensionPath, event, error }))).toEqual([
			{
				extensionPath: files[0]!,
				event: "resources_discover",
				error: "resources_discover result field `skillPaths` must be an array of strings, got string",
			},
			{
				extensionPath: files[0]!,
				event: "resources_discover",
				error: "resources_discover result field `promptPaths` contains 1 non-string entry; they were skipped",
			},
			{ extensionPath: files[1]!, event: "resources_discover", error: "no folders today" },
		]);
	});
});
