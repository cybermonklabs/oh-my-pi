import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/discovery";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getWslWindowsHomeCandidate, runHostProbe } from "@oh-my-pi/pi-coding-agent/discovery/agents";
import { ExtensionRunner, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { ExtensionError } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	type LoadSkillsOptions,
	loadSkills,
	loadSkillsFromDir,
	parseSkillInvocation,
	type Skill,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { restoreEnvValue } from "./helpers/settings-test-state";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/skills");
const collisionFixturesDir = path.resolve(import.meta.dirname, "fixtures/skills-collision");
const first = path.join(collisionFixturesDir, "first");
const second = path.join(collisionFixturesDir, "second");
const mirror = path.join(collisionFixturesDir, "mirror");
const nested = path.join(collisionFixturesDir, "nested", "second");
const skillFile = (root: string, name = "calendar") => path.join(root, name, "SKILL.md");

/**
 * Disable every ambient skill source. Used by `loadSkills` option tests that
 * need to isolate a custom directory or assert "no built-in leakage".
 * Plugin providers (`omp-plugins`, `claude-plugins`, `agent-plugins`) have no
 * toggle; the file-wide isolated home below keeps the developer's real plugin
 * installs out of every assertion, and `explicit-only` extension roots keep
 * enabled user OMP plugin packages from contributing manifest-declared skills.
 */
const DISABLE_ALL_BUILTIN_SKILLS = {
	enableClaudeProject: false,
	enablePiUser: false,
	enablePiProject: false,
	enableAgentsUser: false,
	enableAgentsProject: false,
	extensionRoots: {
		explicit: [],
		configured: [],
		configuredLevel: "user",
		mode: "explicit-only",
	},
} as const;
/** Third-party toggles off, OMP-native agents toggles left at their default (on). */
const THIRD_PARTY_OFF = { enableClaudeProject: false, enablePiUser: false, enablePiProject: false };

/** Loads only `customDirectories`, with every built-in source off. */
const loadCustom = (customDirectories: string[], options: LoadSkillsOptions = {}) =>
	loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories, ...options });

const names = (skills: Skill[]) => skills.map(skill => skill.name).sort();
const fileOf = (skills: Skill[], name: string) => skills.find(skill => skill.name === name)?.filePath;
const collisions = (warnings: Array<{ message: string }>) =>
	warnings.filter(warning => warning.message.includes("name collision"));

/** Writes `<root>/<dir>/SKILL.md` for each entry: extra frontmatter lines, or a full file when it starts with `---`. */
async function writeSkills(root: string, skills: Record<string, string>): Promise<void> {
	for (const dir in skills) {
		const body = skills[dir]!;
		await Bun.write(
			skillFile(root, dir),
			body.startsWith("---") ? body : `---\nname: ${dir}\n${body}\n---\n\n# ${dir}\n`,
		);
	}
}

async function copySkill(from: string, to: string): Promise<void> {
	await fs.mkdir(path.dirname(to), { recursive: true });
	await fs.copyFile(from, to);
}

// Every provider resolves user-level roots from `os.homedir()` and the agent dir; point both at an
// empty temp home so real `~/.omp/plugins` and `~/.agents/skills` installs never leak in. Bun fixes
// `os.homedir()` at process start on POSIX, so HOME alone is not enough.
const isolatedEnvKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const originalEnv: Record<string, string | undefined> = Object.fromEntries(
	isolatedEnvKeys.map(key => [key, process.env[key]]),
);
let isolatedHome = "";
// Re-armed before every test: an inner `mockRestore()` restores the real function, not this spy.
const isolateHomedir = () => spyOn(os, "homedir").mockReturnValue(isolatedHome);

beforeAll(async () => {
	isolatedHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-skills-home-")));
	isolateHomedir();
	for (const key of ["HOME", "USERPROFILE"] as const) {
		process.env[key] = isolatedHome;
		Bun.env[key] = isolatedHome;
	}
	setAgentDir(path.join(isolatedHome, ".omp", "agent"));
});
beforeEach(() => {
	isolateHomedir();
});
afterAll(async () => {
	for (const key of isolatedEnvKeys) restoreEnvValue(key, originalEnv[key]);
	isolateHomedir().mockRestore();
	__resetDirsFromEnvForTests();
	await removeWithRetries(isolatedHome);
});

describe("skill discovery", () => {
	const expectedFixtureSkillOrder = [
		"bad--name",
		"child-skill",
		"different-name",
		"Invalid_Name",
		"this-is-a-very-long-skill-name-that-exceeds-the-sixty-four-character-limit-set-by-the-standard",
		"unknown-field",
		"valid-skill",
	];

	it("loadSkillsFromDir loads a skills root sorted case-insensitively, and nothing from a missing dir or a skill dir", async () => {
		const { skills, warnings } = await loadSkillsFromDir({ dir: fixturesDir, source: "test" });
		expect(skills.map(skill => skill.name)).toEqual(expectedFixtureSkillOrder);
		expect(skills.find(skill => skill.name === "valid-skill")).toMatchObject({
			description: "A valid skill for testing purposes.",
			source: "test",
		});
		expect(warnings).toHaveLength(0);
		expect(skills.some(skill => skill.name === "grandchild-skill")).toBe(false);

		expect(await loadSkillsFromDir({ dir: "/non/existent/path", source: "test" })).toEqual({
			skills: [],
			warnings: [],
		});
		expect((await loadSkillsFromDir({ dir: path.join(fixturesDir, "valid-skill"), source: "test" })).skills).toEqual(
			[],
		);
		// Reserved (namespaced) raw names are rejected too.
		expect(
			(await loadSkillsFromDir({ dir: path.join(collisionFixturesDir, "squatter"), source: "custom:project" }))
				.skills,
		).toEqual([]);
	});

	it("loads customDirectories sorted, with no built-in leakage when built-ins are disabled", async () => {
		const { skills } = await loadCustom([fixturesDir]);
		expect(skills.map(skill => skill.name)).toEqual(expectedFixtureSkillOrder);
		expect(skills.every(skill => skill.source.startsWith("custom"))).toBe(true);
		expect((await loadSkills(DISABLE_ALL_BUILTIN_SKILLS)).skills).toHaveLength(0);
	});

	it.each<{ name: string; options: LoadSkillsOptions; expected?: string[]; drops?: string }>([
		{ name: "includeSkills exact name", options: { includeSkills: ["valid-skill"] }, expected: ["valid-skill"] },
		{ name: "includeSkills glob", options: { includeSkills: ["valid-*"] }, expected: ["valid-skill"] },
		{ name: "empty includeSkills", options: { includeSkills: [] }, expected: undefined },
		{ name: "ignoredSkills exact name", options: { ignoredSkills: ["valid-skill"] }, drops: "valid-skill" },
		{ name: "ignoredSkills glob", options: { ignoredSkills: ["valid-*"] }, drops: "valid-skill" },
		{
			name: "ignoredSkills overriding includeSkills",
			options: { includeSkills: ["valid-*"], ignoredSkills: ["valid-skill"] },
			expected: [],
		},
	])("filters by $name", async ({ options, expected, drops }) => {
		const all = names((await loadCustom([fixturesDir])).skills);
		const filtered = names((await loadCustom([fixturesDir], options)).skills);
		expect(filtered).toEqual(expected ?? all.filter(name => name !== drops));
	});
	describe("extensionDirectories (resources_discover)", () => {
		async function writeSkill(root: string, relDir: string, name: string, description: string): Promise<string> {
			const skillDir = path.join(root, relDir);
			await fs.mkdir(skillDir, { recursive: true });
			const skillPath = path.join(skillDir, "SKILL.md");
			await fs.writeFile(skillPath, `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
			return skillPath;
		}

		it("should load skills from extension directories with extension source labeling", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-skills-"));
			try {
				await writeSkill(tempDir, "flat-ext-skill", "flat-ext-skill", "Flat extension-provided skill.");
				await writeSkill(tempDir, "second-ext-skill", "second-ext-skill", "Second extension-provided skill.");

				const { skills } = await loadSkills({
					...DISABLE_ALL_BUILTIN_SKILLS,
					extensionDirectories: [tempDir],
				});

				const flat = skills.find(s => s.name === "flat-ext-skill");
				expect(flat).toBeDefined();
				expect(skills.some(s => s.name === "second-ext-skill")).toBe(true);
				expect(flat!.source).toBe("extension:user");
				expect(flat!._source?.providerName).toBe("Extension");
			} finally {
				await removeWithRetries(tempDir);
			}
		});

		it("should prefer customDirectories over extensionDirectories on name collision", async () => {
			const customDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-custom-"));
			const extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-ext-"));
			try {
				const customPath = await writeSkill(customDir, "shared-name", "shared-name", "From custom directory.");
				await writeSkill(extensionDir, "shared-name", "shared-name", "From extension directory.");

				const { skills, warnings } = await loadSkills({
					...DISABLE_ALL_BUILTIN_SKILLS,
					customDirectories: [customDir],
					extensionDirectories: [extensionDir],
				});

				const shared = skills.filter(s => s.name === "shared-name");
				expect(shared).toHaveLength(1);
				expect(shared[0].filePath).toBe(customPath);
				expect(shared[0].source).toBe("custom:user");
				expect(warnings.some(w => w.message.includes(`name collision: "shared-name"`))).toBe(true);
			} finally {
				await removeWithRetries(customDir);
				await removeWithRetries(extensionDir);
			}
		});

		it("should apply ignoredSkills to extension directories", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-ignored-"));
			try {
				await writeSkill(tempDir, "ignored-ext-skill", "ignored-ext-skill", "Should be filtered out.");
				await writeSkill(tempDir, "kept-ext-skill", "kept-ext-skill", "Should survive the filter.");

				const { skills } = await loadSkills({
					...DISABLE_ALL_BUILTIN_SKILLS,
					extensionDirectories: [tempDir],
					ignoredSkills: ["ignored-ext-skill"],
				});

				expect(skills.some(s => s.name === "ignored-ext-skill")).toBe(false);
				expect(skills.some(s => s.name === "kept-ext-skill")).toBe(true);
			} finally {
				await removeWithRetries(tempDir);
			}
		});

		it("should dedupe by real path when custom and extension directories overlap", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-overlap-"));
			try {
				await writeSkill(tempDir, "overlap-skill", "overlap-skill", "Reached via two configured routes.");

				const { skills, warnings } = await loadSkills({
					...DISABLE_ALL_BUILTIN_SKILLS,
					customDirectories: [tempDir],
					extensionDirectories: [tempDir],
				});

				expect(skills.filter(s => s.name === "overlap-skill")).toHaveLength(1);
				expect(warnings.some(w => w.message.includes(`name collision: "overlap-skill"`))).toBe(false);
			} finally {
				await removeWithRetries(tempDir);
			}
		});

		it("keeps a custom directory's precedence when it aliases a default-provider skill (regression: PR #9379 review, realpath dedup tier)", async () => {
			const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-alias-project-"));
			const extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-alias-ext-"));
			try {
				await fs.mkdir(path.join(projectDir, ".git"), { recursive: true });
				// The project's default `.claude/skills` provider loads the file first;
				// the user also configured that directory as a custom source.
				const projectSkills = path.join(projectDir, ".claude", "skills");
				const customPath = await writeSkill(projectSkills, "shared-name", "shared-name", "Configured by the user.");
				const extensionPath = await writeSkill(extensionDir, "shared-name", "shared-name", "From an extension.");

				const { skills } = await loadSkills({
					...DISABLE_ALL_BUILTIN_SKILLS,
					enableClaudeProject: true,
					cwd: projectDir,
					customDirectories: [projectSkills],
					extensionDirectories: [extensionDir],
				});

				const shared = skills.filter(s => s.name === "shared-name");
				expect(shared).toHaveLength(1);
				expect(shared[0].filePath).not.toBe(extensionPath);
				expect(await fs.realpath(shared[0].filePath)).toBe(await fs.realpath(customPath));
				expect(shared[0].source).toBe("custom:user");
			} finally {
				await removeWithRetries(projectDir);
				await removeWithRetries(extensionDir);
			}
		});
	});

	it("skips enabled:false skills and hides disable-model-invocation skills (Agent Skills spec)", async () => {
		await using temp = await TempDir.create("@omp-skill-frontmatter-");
		await writeSkills(temp.path(), {
			"disabled-skill": "description: Should not be discovered.\nenabled: false",
			"hidden-by-spec": "description: Hidden via the standard field.\ndisable-model-invocation: true",
		});
		const { skills } = await loadCustom([temp.path()]);
		expect(skills.map(skill => [skill.name, skill.hide])).toEqual([["hidden-by-spec", true]]);
	});

	it("expands ~ in customDirectories", async () => {
		await using home = await TempDir.create("@pi-skills-tilde-home-");
		const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.path());
		await writeSkills(home.join("skills-dir"), { "tilde-skill": "description: From a tilde directory." });
		try {
			expect(names((await loadCustom(["~/skills-dir"])).skills)).toEqual(["tilde-skill"]);
		} finally {
			homedirSpy.mockRestore();
		}
	});

	describe("~/.agents/skills", () => {
		/** Loads with `home` as the user home and a skill written under `home/<relative>/<name>`. */
		async function loadWithHomeSkill(relative: string, name: string, options: LoadSkillsOptions) {
			await using home = await TempDir.create("@pi-agents-home-");
			await using cwd = await TempDir.create("@pi-agents-cwd-");
			await writeSkills(home.join(relative), { [name]: "description: A home skill." });
			const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.path());
			try {
				return (await loadSkills({ ...options, cwd: cwd.path() })).skills;
			} finally {
				homedirSpy.mockRestore();
			}
		}

		it("still loads with the third-party toggles off, unless enableAgentsUser is false (#2401)", async () => {
			const on = await loadWithHomeSkill(".agents/skills", "user-agents-skill", THIRD_PARTY_OFF);
			expect(on.some(skill => skill.name === "user-agents-skill" && skill.source === "agents:user")).toBe(true);
			const off = await loadWithHomeSkill(".agents/skills", "opted-out", {
				...DISABLE_ALL_BUILTIN_SKILLS,
				enableAgentsUser: false,
			});
			expect(off.some(skill => skill.name === "opted-out")).toBe(false);
		});

		it("does not re-enable third-party providers via the agents toggles (PR #2405)", async () => {
			const skills = await loadWithHomeSkill(".config/opencode/skills", "leaked-opencode", THIRD_PARTY_OFF);
			expect(skills.some(skill => skill.name === "leaked-opencode")).toBe(false);
		});

		// The WSL candidate maps USERPROFILE to `/mnt/<drive>/...`, which a Windows host cannot resolve.
		it.skipIf(process.platform === "win32")("loads the Windows host's skills under WSL (#3779)", async () => {
			await using hostHome = await TempDir.create("@pi-agents-wsl-host-");
			await using cwd = await TempDir.create("@pi-agents-wsl-cwd-");
			await writeSkills(hostHome.join(".agents/skills"), {
				"wsl-host-skill": "description: From WSL host USERPROFILE",
			});
			const saved = {
				WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME,
				WSL_INTEROP: process.env.WSL_INTEROP,
				USERPROFILE: process.env.USERPROFILE,
			};
			const previousPlatform = process.platform;
			Object.defineProperty(process, "platform", { value: "linux" });
			process.env.WSL_DISTRO_NAME = "Ubuntu";
			delete process.env.WSL_INTEROP;
			process.env.USERPROFILE = hostHome.path();
			try {
				const { skills } = await loadSkills({ ...THIRD_PARTY_OFF, cwd: cwd.path() });
				expect(skills.find(skill => skill.name === "wsl-host-skill")).toMatchObject({
					source: "agents:user",
					filePath: skillFile(hostHome.join(".agents/skills"), "wsl-host-skill"),
				});
			} finally {
				for (const key in saved) restoreEnvValue(key, saved[key as keyof typeof saved]);
				Object.defineProperty(process, "platform", { value: previousPlatform });
			}
		});

		it("maps a Windows profile to the WSL mount, from USERPROFILE or through interop (#3779)", () => {
			const base = { platform: "linux" as const, wslPath: () => undefined };
			expect(
				getWslWindowsHomeCandidate({
					...base,
					env: { WSL_DISTRO_NAME: "Ubuntu", USERPROFILE: "C:\\Users\\alice" },
				}),
			).toBe("/mnt/c/Users/alice");
			expect(
				getWslWindowsHomeCandidate({
					platform: "linux",
					env: { WSL_DISTRO_NAME: "Ubuntu" },
					windowsUserProfile: () => "C:\\Users\\alice",
					wslPath: () => "/mnt/c/Users/alice",
				}),
			).toBe("/mnt/c/Users/alice");
		});

		it("kills a host probe that never exits, and returns trimmed stdout from one that succeeds (#8402)", () => {
			// Real OS timer: spawnSync's `timeout` must actually kill a blocked child.
			const start = performance.now();
			expect(runHostProbe([process.execPath, "-e", "await Bun.sleep(60_000)"], 25)).toBeUndefined();
			expect(performance.now() - start).toBeLessThan(1_000);
			expect(runHostProbe([process.execPath, "-e", "process.stdout.write('  host-home  ')"])).toBe("host-home");
		});
	});
});

describe("manual skill visibility", () => {
	it("hides exact matches without removing them, on top of frontmatter visibility, while ignored matches are removed", async () => {
		await using temp = await TempDir.create("@manual-skills-");
		await writeSkills(temp.path(), {
			"valid-skill": "description: Valid",
			"other-skill": "description: Other",
			hidden: "description: Hidden\nhide: true",
			"explicit-false": "description: Explicitly visible\nhide: false",
		});
		const { skills } = await loadCustom([temp.path()], { manualSkills: ["valid-skill", "explicit-false"] });
		expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
			["explicit-false", true],
			["hidden", true],
			["other-skill", false],
			["valid-skill", true],
		]);
		const ignored = await loadCustom([temp.path()], {
			manualSkills: ["valid-skill"],
			ignoredSkills: ["valid-skill"],
		});
		expect(names(ignored.skills)).not.toContain("valid-skill");
	});

	it("matches raw names through namespaces and collision suffixes", async () => {
		const pair = await loadCustom([first, second], { manualSkills: ["calendar"] });
		expect(pair.skills).toHaveLength(2);
		expect(pair.skills.every(skill => skill.hide === true)).toBe(true);
		const triple = await loadCustom([first, second, nested], { manualSkills: ["calend*"] });
		expect(names(triple.skills)).toEqual(["calendar", "second/calendar", "second/calendar~2"]);
		expect(triple.skills.every(skill => skill.hide === true)).toBe(true);
	});

	it("matches namespaced final names and drops matches from the system prompt", async () => {
		const { skills } = await loadCustom([first, second], { manualSkills: ["second/*"] });
		expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
			["calendar", false],
			["second/calendar", true],
		]);
		await using project = await TempDir.create("@manual-skills-prompt-");
		const prompt = await buildSystemPrompt({
			cwd: project.path(),
			contextFiles: [],
			rules: [],
			toolNames: ["read"],
			skills,
		});
		const text = prompt.systemPrompt.join("\n");
		expect(text).toContain("First calendar skill.");
		expect(text).not.toContain("Second calendar skill.");
	});
});

describe("collision handling", () => {
	it("keeps the first-admitted skill on its bare name and namespaces a differing later one", async () => {
		const { skills, warnings } = await loadCustom([first, second]);
		expect(names(skills)).toEqual(["calendar", "second/calendar"]);
		expect(fileOf(skills, "calendar")).toBe(skillFile(first));
		expect(fileOf(skills, "second/calendar")).toBe(skillFile(second));
		expect(collisions(warnings).map(warning => warning.message)).toEqual([
			expect.stringContaining('available as "second/calendar"'),
		]);

		// skill:// resolves the bare name to the winner and the collision to its namespaced form.
		const handler = new SkillProtocolHandler();
		const resolve = async (url: string) => (await handler.resolve(parseInternalUrl(url)!, { skills })).content;
		expect(await resolve("skill://calendar")).toContain("Calendar (First)");
		expect(await resolve("skill://second/calendar")).toContain("Calendar (Second)");
		expect(await resolve("skill://second/calendar/SKILL.md")).toContain("Calendar (Second)");
	});

	it("silently collapses identical skills, same-name or across namespaces", async () => {
		const same = await loadCustom([first, mirror]);
		expect(same.skills.map(skill => [skill.name, skill.filePath])).toEqual([["calendar", skillFile(first)]]);
		expect(same.warnings.filter(warning => warning.message.includes("collision"))).toHaveLength(0);

		await using temp = await TempDir.create("@omp-skills-mirror-");
		await copySkill(skillFile(second), skillFile(temp.join("third")));
		const across = await loadCustom([first, second, temp.join("third")]);
		expect(names(across.skills)).toEqual(["calendar", "second/calendar"]);
		expect(collisions(across.warnings)).toHaveLength(1);
	});

	it("does not collapse identical bodies with differing frontmatter", async () => {
		await using dirA = await TempDir.create("@skills-fm-a-");
		await using dirB = await TempDir.create("@skills-fm-b-");
		const body = "# Calendar\n\nSame body text for both skills.\n";
		for (const [dir, letter] of [
			[dirA, "A"],
			[dirB, "B"],
		] as const) {
			await writeSkills(dir.path(), {
				calendar: `---\nname: calendar\ndescription: Description ${letter}.\n---\n\n${body}`,
			});
		}
		const { skills, warnings } = await loadCustom([dirA.path(), dirB.path()]);
		const namespaced = `${path.basename(dirB.path())}/calendar`;
		expect(skills.find(skill => skill.name === "calendar")).toMatchObject({
			filePath: skillFile(dirA.path()),
			description: "Description A.",
		});
		expect(skills.find(skill => skill.name === namespaced)).toMatchObject({
			filePath: skillFile(dirB.path()),
			description: "Description B.",
		});
		expect(collisions(warnings).length).toBeGreaterThan(0);
	});

	describe("against project provider skills", () => {
		const providerOptions = { enableClaudeProject: true, enableAgentsProject: true };

		it("lets a custom override that matches a namespaced provider alias take the bare name (#7190)", async () => {
			// .claude holds the bare name, .agents is namespaced, and the override is byte-identical to .agents.
			await using project = await TempDir.create("@skills-provider-copies-");
			const claudeFile = skillFile(project.join(".claude/skills"));
			await copySkill(skillFile(first), claudeFile);
			await copySkill(skillFile(second), skillFile(project.join(".agents/skills")));
			const { skills, warnings } = await loadCustom([second], { ...providerOptions, cwd: project.path() });
			expect(names(skills)).toEqual(["calendar", "claude/calendar"]);
			expect(fileOf(skills, "calendar")).toBe(skillFile(second));
			expect(fileOf(skills, "claude/calendar")).toBe(claudeFile);
			// Only the displacement is reported; the dropped alias's own warning is retracted.
			expect(collisions(warnings).map(warning => warning.message)).toEqual([
				expect.stringContaining('available as "claude/calendar"'),
			]);
		});

		it("drops a provider skill identical to a custom override instead of re-admitting it", async () => {
			await using project = await TempDir.create("@skills-provider-identical-");
			await copySkill(skillFile(first), skillFile(project.join(".claude/skills")));
			const { skills, warnings } = await loadCustom([mirror], { ...providerOptions, cwd: project.path() });
			expect(skills.map(skill => [skill.name, skill.filePath])).toEqual([["calendar", skillFile(mirror)]]);
			expect(warnings.filter(warning => warning.message.includes("collision"))).toHaveLength(0);
		});

		it("displaces a provider skill onto its namespace, suffixes a custom root taking that slot, and lets manualSkills target it", async () => {
			// .claude/skills/calendar's dotted home falls back to the provider id "claude"; a custom root
			// literally named "claude" derives the same namespace and collides with that taken slot.
			await using project = await TempDir.create("@skills-displaced-");
			const providerFile = skillFile(project.join(".claude/skills"));
			const claudeRoot = project.join("x", "claude");
			await copySkill(skillFile(first), providerFile);
			await copySkill(skillFile(nested), skillFile(claudeRoot));
			const options = { enableClaudeProject: true, cwd: project.path() };
			const { skills } = await loadCustom([second, claudeRoot], options);
			expect(skills.map(skill => [skill.name, skill.filePath]).sort()).toEqual([
				["calendar", skillFile(second)],
				["claude/calendar", providerFile],
				["claude/calendar~2", skillFile(claudeRoot)],
			]);

			const manual = await loadCustom([second, claudeRoot], { ...options, manualSkills: ["claude/calendar"] });
			expect(manual.skills.map(skill => [skill.name, skill.hide === true]).sort()).toEqual([
				["calendar", false],
				["claude/calendar", true],
				["claude/calendar~2", false],
			]);
		});
	});

	it("normalizes derived namespaces to a token-safe, addressable form", async () => {
		const spaced = await fs.mkdtemp(path.join(os.tmpdir(), "My Skills-"));
		try {
			await copySkill(skillFile(second), skillFile(spaced));
			const { skills } = await loadCustom([first, spaced]);
			const alias = skills.find(skill => skill.filePath.includes("My Skills"))!.name;
			expect(alias).toMatch(/^My-Skills-[^/]+\/calendar$/);
			const resolved = await new SkillProtocolHandler().resolve(parseInternalUrl(`skill://${alias}`)!, { skills });
			expect(resolved.content).toContain("Calendar (Second)");
			expect(parseSkillInvocation(`/skill:${alias}`)?.name).toBe(alias);
		} finally {
			await removeWithRetries(spaced);
		}
	});

	it("prefers an exact namespaced skill over a bare skill sharing the namespace", async () => {
		// A root literally named "calendar" holding a differing "calendar" yields "calendar/calendar".
		await using root = await TempDir.create("@skills-selfnamed-");
		const selfNamed = root.join("calendar");
		await copySkill(skillFile(second), skillFile(selfNamed));
		const { skills } = await loadCustom([first, selfNamed]);
		expect(names(skills)).toEqual(["calendar", "calendar/calendar"]);
		const handler = new SkillProtocolHandler();
		expect((await handler.resolve(parseInternalUrl("skill://calendar")!, { skills })).content).toContain(
			"Calendar (First)",
		);
		expect((await handler.resolve(parseInternalUrl("skill://calendar/calendar")!, { skills })).content).toContain(
			"Calendar (Second)",
		);
	});

	it("keeps every differing skill when two share a namespace, suffixing the later one", async () => {
		const { skills, warnings } = await loadCustom([first, second, nested]);
		expect(names(skills)).toEqual(["calendar", "second/calendar", "second/calendar~2"]);
		expect(fileOf(skills, "second/calendar~2")).toBe(skillFile(nested));
		expect(collisions(warnings)).toHaveLength(2);
	});

	it("keeps a differing skill whose body matches a genuine ~N raw name", async () => {
		// A legal raw name ending in `~N` is not a generated suffix: `tilde-third/foo` keeps its own namespace.
		const [main, tildeSecond, third] = ["tilde-main", "tilde-second", "tilde-third"].map(dir =>
			path.join(collisionFixturesDir, dir),
		);
		const { skills, warnings } = await loadCustom([main!, tildeSecond!, third!]);
		expect(skills.map(skill => [skill.name, skill.filePath]).sort()).toEqual([
			["foo", skillFile(main!, "foo")],
			["foo~2", skillFile(main!, "foo-raw")],
			["tilde-second/foo", skillFile(tildeSecond!, "foo")],
			["tilde-second/foo~2", skillFile(tildeSecond!, "foo-raw")],
			["tilde-third/foo", skillFile(third!, "foo")],
		]);
		expect(collisions(warnings)).toHaveLength(3);
	});

	it("refuses a raw skill name that claims a namespaced address", async () => {
		const { skills, warnings } = await loadCustom([path.join(collisionFixturesDir, "squatter"), first, second]);
		expect(names(skills)).toEqual(["calendar", "second/calendar"]);
		expect(fileOf(skills, "second/calendar")).toBe(skillFile(second));
		expect(warnings.some(warning => warning.message.includes("path separator"))).toBe(true);
	});

	it.each<{ name: string; options: LoadSkillsOptions; expected: string[] }>([
		{
			name: "disables a namespaced skill by its own extension id",
			options: { disabledExtensions: ["skill:second/calendar"] },
			expected: ["calendar"],
		},
		{
			name: "includes by namespaced pattern only the namespaced loser",
			options: { includeSkills: ["second/*"] },
			expected: ["second/calendar"],
		},
		{
			name: "ignores by namespaced pattern only the namespaced loser",
			options: { ignoredSkills: ["second/*"] },
			expected: ["calendar"],
		},
		{
			name: "keeps the bare winner when includeSkills names it directly",
			options: { includeSkills: ["calendar"] },
			expected: ["calendar"],
		},
	])("$name", async ({ options, expected }) => {
		const { skills } = await loadCustom([first, second], options);
		expect(skills.map(skill => skill.name)).toEqual(expected);
		if (expected[0] === "calendar") expect(skills[0]!.filePath).toBe(skillFile(first));
	});
});

describe("session resources_discover lifecycle (issue: PR #9379 review)", () => {
	/**
	 * Writes an on-disk extension whose `resources_discover` handler only
	 * returns a skill path once its `session_start` handler has already run
	 * (recorded via a marker file — the extension runs in its own dynamic
	 * import, so it can't share a closure variable with the test) — mirroring
	 * a real extension that derives discovery state during `session_start`.
	 * Pre-fix, `sdk.ts` emitted `resources_discover` before any mode called
	 * `initialize()`/`session_start`, so this handler always saw no marker and
	 * returned nothing — the skill never reached `session.skills`.
	 */
	async function writeStartupOrderingExtension(
		extensionsDir: string,
		markerPath: string,
		skillDir: string,
	): Promise<string> {
		await fs.mkdir(extensionsDir, { recursive: true });
		const extPath = path.join(extensionsDir, "startup-ordering.ts");
		await fs.writeFile(
			extPath,
			`import * as fs from "node:fs";
export default function (pi) {
	pi.on("session_start", () => {
		fs.writeFileSync(${JSON.stringify(markerPath)}, "started");
	});
	pi.on("resources_discover", () => {
		if (!fs.existsSync(${JSON.stringify(markerPath)})) return undefined;
		return { skillPaths: [${JSON.stringify(skillDir)}] };
	});
}
`,
		);
		return extPath;
	}

	async function writeStartupSkill(root: string): Promise<void> {
		const skillDir = path.join(root, "startup-discovered-skill");
		await fs.mkdir(skillDir, { recursive: true });
		await fs.writeFile(
			path.join(skillDir, "SKILL.md"),
			"---\nname: startup-discovered-skill\ndescription: Contributed via resources_discover at startup.\n---\n\nbody\n",
		);
	}

	it("folds resources_discover skillPaths into session.skills only after session_start has fired", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-startup-skill-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			await writeStartupSkill(tempDir);
			const markerPath = path.join(tempDir, "session-started.marker");
			const extPath = await writeStartupOrderingExtension(path.join(tempDir, "ext"), markerPath, tempDir);

			// Direct extension loading + `new AgentSession(...)`, not
			// `createAgentSession()`: the SDK entrypoint also runs
			// `initializeWithSettings` and wires process-global registries
			// (model lifecycle, settings) that other suites assert against —
			// unrelated global state this test must not touch.
			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
			});

			const runtimeErrors: ExtensionError[] = [];

			// The bug this regresses: emitting resources_discover before
			// session_start means the marker file doesn't exist yet, and the
			// handler above returns nothing.
			const markerExistsBeforeStart = await fs.access(markerPath).then(
				() => true,
				() => false,
			);
			expect(markerExistsBeforeStart).toBe(false);

			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});

			expect(runtimeErrors).toEqual([]);
			expect(session.skills.some(skill => skill.name === "startup-discovered-skill")).toBe(true);

			// `/reload-plugins` re-emits resources_discover with reason "reload";
			// the marker persists across reloads, so the skill must still be found.
			await session.refreshSkills({ rediscover: true });
			expect(session.skills.some(skill => skill.name === "startup-discovered-skill")).toBe(true);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("keeps extension-contributed skills on an ordinary rescan without re-running reload handlers (regression: PR #9379 review, manage_skill refresh)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-ordinary-rescan-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			await writeStartupSkill(tempDir);
			// Counts reload-reason emissions on disk (the extension runs in its own
			// dynamic import, so it cannot share a closure with the test).
			const reloadLog = path.join(tempDir, "reloads.log");
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "reload-counter.ts");
			await fs.writeFile(
				extPath,
				`import * as fs from "node:fs";
export default function (pi) {
	pi.on("resources_discover", event => {
		if (event.reason === "reload") fs.appendFileSync(${JSON.stringify(reloadLog)}, "reload\\n");
		return { skillPaths: [${JSON.stringify(tempDir)}] };
	});
}
`,
			);
			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
			});
			await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			const readReloads = () =>
				fs.readFile(reloadLog, "utf8").then(
					text => text.split("\n").filter(Boolean).length,
					() => 0,
				);

			// What manage_skill and live `skills.*` edits call.
			await session.refreshSkills();
			expect(await readReloads()).toBe(0);
			expect(session.skills.some(skill => skill.name === "startup-discovered-skill")).toBe(true);

			await session.refreshSkills({ rediscover: true });
			expect(await readReloads()).toBe(1);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("rediscovers extension skill directories for the new cwd when refreshSkillsAndCommands runs after a cwd change (regression: PR #9379 review, TUI /move)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-cwd-rediscover-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const projectA = path.join(tempDir, "a");
			const projectB = path.join(tempDir, "b");
			for (const [project, name] of [
				[projectA, "skill-from-a"],
				[projectB, "skill-from-b"],
			]) {
				await fs.mkdir(path.join(project, "skills", name), { recursive: true });
				await fs.writeFile(
					path.join(project, "skills", name, "SKILL.md"),
					`---\nname: ${name}\ndescription: Contributed for ${name}.\n---\n\nbody\n`,
				);
			}
			// Contributes the skills directory of whatever cwd the event names.
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "cwd-skills.ts");
			await fs.writeFile(
				extPath,
				`import * as path from "node:path";
export default function (pi) {
	pi.on("resources_discover", event => ({ skillPaths: [path.join(event.cwd, "skills")] }));
}
`,
			);
			const loaded = await loadExtensions([extPath], projectA);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(projectA);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				projectA,
				sessionManager,
				modelRegistry,
			);
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
			});
			await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			expect(session.skills.some(skill => skill.name === "skill-from-a")).toBe(true);

			// What interactive-mode applyCwdChange (TUI /move, resume from another project) runs.
			sessionManager.setCwdWithoutRelocation(projectB);
			await session.refreshSkillsAndCommands();

			const names = session.skills.map(skill => skill.name);
			expect(names).toContain("skill-from-b");
			expect(names).not.toContain("skill-from-a");
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("still emits resources_discover at startup for a session with a fixed skill snapshot (options.skills)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-fixed-skills-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const markerPath = path.join(tempDir, "resources-discover.marker");
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "fixed-skills-observer.ts");
			await fs.writeFile(
				extPath,
				`import * as fs from "node:fs";
export default function (pi) {
	pi.on("resources_discover", () => {
		fs.writeFileSync(${JSON.stringify(markerPath)}, "discovered");
		return { skillPaths: [${JSON.stringify(tempDir)}] };
	});
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			// A fixed skill snapshot (the SDK caller supplied `options.skills`,
			// which maps to `skillsReloadable: false`) must not suppress the
			// `resources_discover` event itself — only the skill rescan it
			// would otherwise trigger.
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [],
				skillsReloadable: false,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});

			expect(runtimeErrors).toEqual([]);
			const markerFired = await fs.access(markerPath).then(
				() => true,
				() => false,
			);
			expect(markerFired).toBe(true);
			// The skill rescan is skipped for a fixed snapshot: the returned
			// skillPaths never reach session.skills.
			expect(session.skills.some(skill => skill.name === "startup-discovered-skill")).toBe(false);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("merges resources_discover skillPaths into a subagent's inherited fixed skill snapshot (mergeDiscoveredSkillPaths)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-skills-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			// A skill the subagent's own resources_discover handler contributes.
			const discoveredDir = path.join(tempDir, "task-discovered-skill");
			await fs.mkdir(discoveredDir, { recursive: true });
			await fs.writeFile(
				path.join(discoveredDir, "SKILL.md"),
				"---\nname: task-discovered-skill\ndescription: Contributed by a task subagent's own extension instance.\n---\n\nbody\n",
			);
			// A skill that must sort *before* the inherited "shared-skill" entry
			// (regression: PR #9379 round-6 review) — appending discovered skills
			// after the inherited snapshot without re-sorting would leave this
			// after "shared-skill" in `session.skills` instead of before it.
			const earlySortingDir = path.join(tempDir, "aaa-discovered-skill");
			await fs.mkdir(earlySortingDir, { recursive: true });
			await fs.writeFile(
				path.join(earlySortingDir, "SKILL.md"),
				"---\nname: aaa-discovered-skill\ndescription: Sorts before the inherited snapshot entry alphabetically.\n---\n\nbody\n",
			);
			// A colliding name held by a *configured* source (custom:user): the
			// inherited entry wins — first configured source keeps priority.
			const collidingDir = path.join(tempDir, "shared-skill");
			await fs.mkdir(collidingDir, { recursive: true });
			await fs.writeFile(
				path.join(collidingDir, "SKILL.md"),
				"---\nname: shared-skill\ndescription: Discovered version — must lose to the inherited configured one.\n---\n\nbody\n",
			);
			// A colliding name held by a *default provider* source (claude:user):
			// the discovered configured source must replace it, mirroring
			// `loadSkills`'s custom-directory precedence (PR #9379 review).
			const providerDir = path.join(tempDir, "provider-skill");
			await fs.mkdir(providerDir, { recursive: true });
			await fs.writeFile(
				path.join(providerDir, "SKILL.md"),
				"---\nname: provider-skill\ndescription: Discovered version — must replace the provider-sourced one.\n---\n\nbody\n",
			);
			// A skill explicitly disabled by the user (`disabledExtensions:
			// ["skill:disabled-skill"]` below): the merge must honor that gate
			// the same way the full-rescan `loadSkills` path does, not just
			// ignoredSkills/includeSkills.
			const extDir = path.join(tempDir, "ext-skill");
			await fs.mkdir(extDir, { recursive: true });
			await fs.writeFile(
				path.join(extDir, "SKILL.md"),
				"---\nname: ext-skill\ndescription: Child extension version — replaces the parent-discovered one.\n---\n\nbody\n",
			);
			const disabledDir = path.join(tempDir, "disabled-skill");
			await fs.mkdir(disabledDir, { recursive: true });
			await fs.writeFile(
				path.join(disabledDir, "SKILL.md"),
				"---\nname: disabled-skill\ndescription: Disabled by the user — must never enter the child snapshot.\n---\n\nbody\n",
			);

			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "task-merge-observer.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(tempDir)}] }));
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			// Simulates `buildSubagentSessionOptions` in task/executor.ts: the
			// parent forwards its own already-discovered `skills` (perf only)
			// and sets `mergeDiscoveredSkillPaths`, unlike a direct SDK caller
			// who supplies `options.skills` to freeze the set outright.
			const inheritedSkill: Skill = {
				name: "shared-skill",
				description: "Inherited from the parent session — must win on collision.",
				filePath: path.join(tempDir, "inherited", "SKILL.md"),
				baseDir: path.join(tempDir, "inherited"),
				source: "custom:user",
			};
			const inheritedProviderSkill: Skill = {
				name: "provider-skill",
				description: "Inherited from a default provider — must be replaced.",
				filePath: path.join(tempDir, "inherited-provider", "SKILL.md"),
				baseDir: path.join(tempDir, "inherited-provider"),
				source: "claude:user",
			};
			// An extension-sourced entry inherited from the PARENT's discovery
			// pass: the child's own rescan would only see the child's extension
			// directories, so the child's contribution replaces it
			// (PR #9379 round-6 review).
			const inheritedExtensionSkill: Skill = {
				name: "ext-skill",
				description: "Inherited from the parent's extension discovery — must be replaced.",
				filePath: path.join(tempDir, "inherited-ext", "SKILL.md"),
				baseDir: path.join(tempDir, "inherited-ext"),
				source: "extension:user",
			};
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({
					"compaction.enabled": false,
					disabledExtensions: ["skill:disabled-skill"],
				}),
				modelRegistry,
				extensionRunner,
				skills: [inheritedSkill, inheritedProviderSkill, inheritedExtensionSkill],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});

			expect(runtimeErrors).toEqual([]);
			// The newly discovered skill is added onto the inherited snapshot...
			expect(session.skills.some(skill => skill.name === "task-discovered-skill")).toBe(true);
			// ...but a name collision with a *configured* inherited source keeps
			// the inherited snapshot's version (first configured source wins).
			const shared = session.skills.find(skill => skill.name === "shared-skill");
			expect(shared?.description).toBe("Inherited from the parent session — must win on collision.");
			expect(session.skills.filter(skill => skill.name === "shared-skill")).toHaveLength(1);
			// A default-provider inherited skill is replaced by the discovered
			// configured source, matching `loadSkills` precedence.
			const provider = session.skills.find(skill => skill.name === "provider-skill");
			expect(provider?.description).toBe("Discovered version — must replace the provider-sourced one.");
			expect(provider?.source).toBe("extension:user");
			expect(session.skills.filter(skill => skill.name === "provider-skill")).toHaveLength(1);
			// A parent-discovered extension entry is replaced by the child's own
			// extension contribution (the child's rescan would never see the
			// parent's directory).
			const ext = session.skills.find(skill => skill.name === "ext-skill");
			expect(ext?.description).toBe("Child extension version — replaces the parent-discovered one.");
			expect(session.skills.filter(skill => skill.name === "ext-skill")).toHaveLength(1);
			// A skill the user disabled cannot re-enter through this merge path.
			expect(session.skills.some(skill => skill.name === "disabled-skill")).toBe(false);
			// The merged array must be re-sorted by the same `compareSkillOrder`
			// comparator the full-rescan path uses (extensibility/skills.ts),
			// not left as the inherited snapshot followed by append order
			// (regression: PR #9379 round-6 review).
			expect(session.skills.map(skill => skill.name)).toEqual([
				"aaa-discovered-skill",
				"ext-skill",
				"provider-skill",
				"shared-skill",
				"task-discovered-skill",
			]);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("adds no discovered skill to a merge-marked subagent snapshot when skills.enabled is false (regression: PR #9379 review)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-skills-disabled-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const discoveredDir = path.join(tempDir, "task-discovered-skill");
			await fs.mkdir(discoveredDir, { recursive: true });
			await fs.writeFile(
				path.join(discoveredDir, "SKILL.md"),
				"---\nname: task-discovered-skill\ndescription: Must stay out while skills are off.\n---\n\nbody\n",
			);
			const markerPath = path.join(tempDir, "resources-discover.marker");
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "task-merge-disabled-observer.ts");
			await fs.writeFile(
				extPath,
				`import * as fs from "node:fs";
export default function (pi) {
	pi.on("resources_discover", () => {
		fs.writeFileSync(${JSON.stringify(markerPath)}, "discovered");
		return { skillPaths: [${JSON.stringify(tempDir)}] };
	});
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			// The master switch gates the merge exactly as it gates `loadSkills`.
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false, "skills.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});

			expect(runtimeErrors).toEqual([]);
			// The handler ran, so a missing skill means the merge refused it.
			expect(await Bun.file(markerPath).exists()).toBe(true);
			expect(session.skills).toEqual([]);

			await session.refreshSkills({ rediscover: true });
			expect(session.skills).toEqual([]);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("still emits resources_discover on /reload-plugins for a session with a fixed skill snapshot", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-fixed-skills-reload-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const reasonsPath = path.join(tempDir, "resources-discover-reasons.log");
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "fixed-skills-reload-observer.ts");
			await fs.writeFile(
				extPath,
				`import * as fs from "node:fs";
export default function (pi) {
	pi.on("resources_discover", event => {
		fs.appendFileSync(${JSON.stringify(reasonsPath)}, event.reason + "\\n");
		return { skillPaths: [${JSON.stringify(tempDir)}] };
	});
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			// Same fixed-snapshot contract as startup, but exercised through
			// `/reload-plugins` (`session.refreshSkills({ rediscover: true })`): the event must
			// still fire with reason "reload" even though the skill rescan
			// it would otherwise trigger stays skipped.
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [],
				skillsReloadable: false,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});
			expect(runtimeErrors).toEqual([]);

			await session.refreshSkills({ rediscover: true });

			const reasons = await fs.readFile(reasonsPath, "utf8");
			expect(reasons.trim().split("\n")).toEqual(["startup", "reload"]);
			// The skill rescan is skipped for a fixed snapshot: the returned
			// skillPaths never reach session.skills, even after reload.
			expect(session.skills.some(skill => skill.name === "startup-discovered-skill")).toBe(false);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("dedups a symlinked skill directory discovered under two different names by its resolved real path (regression: PR #9379 review, mergeDiscoveredSkillDirectories realpath dedup)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-realpath-dedup-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			// A skill with no `name` frontmatter: its derived name is the
			// containing directory's own basename (discovery/helpers.ts), so two
			// symlinks to this same file under different link names derive two
			// different names — dedup by name alone would miss them.
			const realSkillDir = path.join(tempDir, "real-skill");
			await fs.mkdir(realSkillDir, { recursive: true });
			await fs.writeFile(
				path.join(realSkillDir, "SKILL.md"),
				"---\ndescription: Reached through two symlinked directory names.\n---\n\nbody\n",
			);
			const dirA = path.join(tempDir, "dir-a");
			const dirB = path.join(tempDir, "dir-b");
			await fs.mkdir(dirA, { recursive: true });
			await fs.mkdir(dirB, { recursive: true });
			await fs.symlink(realSkillDir, path.join(dirA, "link-one"));
			await fs.symlink(realSkillDir, path.join(dirB, "link-two"));

			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "realpath-dedup-observer.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(dirA)}, ${JSON.stringify(dirB)}] }));
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});
			expect(runtimeErrors).toEqual([]);

			const matches = session.skills.filter(skill => skill.name === "link-one" || skill.name === "link-two");
			expect(matches).toHaveLength(1);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("first contributing directory wins a same-name replacement across discovered dirs (regression: PR #9379 round-7 review)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-first-wins-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const dirA = path.join(tempDir, "dir-a");
			const dirB = path.join(tempDir, "dir-b");
			for (const [dir, label] of [
				[dirA, "first"],
				[dirB, "second"],
			] as const) {
				const skillDir = path.join(dir, "dup-skill");
				await fs.mkdir(skillDir, { recursive: true });
				await fs.writeFile(
					path.join(skillDir, "SKILL.md"),
					`---\nname: dup-skill\ndescription: ${label} directory version\n---\n\nbody\n`,
				);
			}

			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "first-wins-observer.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(dirA)}, ${JSON.stringify(dirB)}] }));
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			// The inherited snapshot holds a replaceable (provider-sourced) entry
			// under the same name — both directories try to replace it; the
			// FIRST must win, mirroring loadSkills's configured-source policy.
			const inheritedProviderSkill: Skill = {
				name: "dup-skill",
				description: "Inherited provider version — replaced by the FIRST discovered dir.",
				filePath: path.join(tempDir, "inherited", "SKILL.md"),
				baseDir: path.join(tempDir, "inherited"),
				source: "claude:user",
			};
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [inheritedProviderSkill],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});
			expect(runtimeErrors).toEqual([]);

			const dup = session.skills.filter(skill => skill.name === "dup-skill");
			expect(dup).toHaveLength(1);
			expect(dup[0].description).toBe("first directory version");
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("drops a previously discovered skill on reload when its directory stops contributing (regression: PR #9379 round-7 review)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-reload-drop-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const skillDir = path.join(tempDir, "transient-skill");
			await fs.mkdir(skillDir, { recursive: true });
			await fs.writeFile(
				path.join(skillDir, "SKILL.md"),
				"---\nname: transient-skill\ndescription: Contributed at startup, withdrawn on reload.\n---\n\nbody\n",
			);

			const togglePath = path.join(tempDir, "contribute.flag");
			await fs.writeFile(togglePath, "yes");
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "withdrawing-observer.ts");
			await fs.writeFile(
				extPath,
				`import * as fs from "node:fs";
export default function (pi) {
	pi.on("resources_discover", () => {
		if (!fs.existsSync(${JSON.stringify(togglePath)})) return { skillPaths: [] };
		return { skillPaths: [${JSON.stringify(tempDir)}] };
	});
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});
			expect(runtimeErrors).toEqual([]);
			expect(session.skills.some(skill => skill.name === "transient-skill")).toBe(true);

			// The handler withdraws its contribution; `/reload-plugins` must
			// reconcile the snapshot back to the inherited base, not leave the
			// stale skill in the prompt until the child is recreated.
			await fs.rm(togglePath);
			await session.refreshSkills({ rediscover: true });

			expect(session.skills.some(skill => skill.name === "transient-skill")).toBe(false);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("keeps a stale-skill rediscovery's re-pointed and dropped inherited skills on reload", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-reload-repoint-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const contributedDir = path.join(tempDir, "contributed");
			await fs.mkdir(path.join(contributedDir, "ext-skill"), { recursive: true });
			await fs.writeFile(
				path.join(contributedDir, "ext-skill", "SKILL.md"),
				"---\nname: ext-skill\ndescription: Contributed by the child's extension.\n---\n\nbody\n",
			);
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "contributing-observer.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(contributedDir)}] }));
}
`,
			);
			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			const oldDir = path.join(tempDir, "plugin-v1", "plugin-skill");
			const newDir = path.join(tempDir, "plugin-v2", "plugin-skill");
			const inherited: Skill = {
				name: "plugin-skill",
				description: "Inherited from the parent.",
				filePath: path.join(oldDir, "SKILL.md"),
				baseDir: oldDir,
				source: "claude:user",
			};
			const goneDir = path.join(tempDir, "plugin-v1", "gone-skill");
			const gone: Skill = {
				name: "gone-skill",
				description: "Inherited from the parent; the upgrade removed it.",
				filePath: path.join(goneDir, "SKILL.md"),
				baseDir: goneDir,
				source: "claude:user",
			};
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [inherited, gone],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});
			await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			expect(session.skills.map(skill => skill.name)).toEqual(["ext-skill", "gone-skill", "plugin-skill"]);

			// A plugin upgrade moved one inherited skill and removed the other; `skill://` rediscovery
			// re-points the first and drops the second from the fixed list.
			const host = session.skillRediscoveryHost();
			const repointed = session.skills.flatMap(skill => {
				if (skill.name === "gone-skill") return [];
				if (skill.name !== "plugin-skill") return [skill];
				return [{ ...skill, filePath: path.join(newDir, "SKILL.md"), baseDir: newDir }];
			});
			await host.replaceSkills?.(repointed);

			await session.refreshSkills({ rediscover: true });

			const pluginSkill = session.skills.find(skill => skill.name === "plugin-skill");
			expect(pluginSkill?.filePath).toBe(path.join(newDir, "SKILL.md"));
			expect(session.skills.map(skill => skill.name)).toEqual(["ext-skill", "plugin-skill"]);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("detects a frontmatter-only change (hide) on reload, not just name/filePath/description (regression: PR #9379 review, mergeDiscoveredSkillDirectories unchanged comparison)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-reload-hide-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const skillDir = path.join(tempDir, "toggle-visibility-skill");
			await fs.mkdir(skillDir, { recursive: true });
			const skillPath = path.join(skillDir, "SKILL.md");
			await fs.writeFile(
				skillPath,
				"---\nname: toggle-visibility-skill\ndescription: Same name, path, and description across reload.\n---\n\nbody\n",
			);

			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "static-observer.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(tempDir)}] }));
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});
			expect(runtimeErrors).toEqual([]);
			const before = session.skills.find(skill => skill.name === "toggle-visibility-skill");
			expect(before?.hide).toBeFalsy();

			// Same name, filePath, and description — only the frontmatter's
			// `hide` flag changes. The reload must still pick this up instead of
			// treating the directory's contribution as unchanged.
			await fs.writeFile(
				skillPath,
				"---\nname: toggle-visibility-skill\ndescription: Same name, path, and description across reload.\nhide: true\n---\n\nbody\n",
			);
			await session.refreshSkills({ rediscover: true });

			const after = session.skills.find(skill => skill.name === "toggle-visibility-skill");
			expect(after?.hide).toBe(true);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("refreshes an inherited skill's metadata when the child rediscovers it at the same path (regression: PR #9379 review, mergeDiscoveredSkillDirectories same-path refresh)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-inherited-refresh-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const skillDir = path.join(tempDir, "shared-extension-skill");
			await fs.mkdir(skillDir, { recursive: true });
			const skillPath = path.join(skillDir, "SKILL.md");
			await fs.writeFile(
				skillPath,
				"---\nname: shared-extension-skill\ndescription: Contributed by the parent's and child's extension.\n---\n\nbody\n",
			);
			// The parent's own resources_discover pass already put this file in the
			// snapshot the child inherits.
			const inherited: Skill = {
				name: "shared-extension-skill",
				description: "Contributed by the parent's and child's extension.",
				filePath: skillPath,
				baseDir: skillDir,
				source: "extension:user",
				_source: { provider: "extension", providerName: "Extension", path: skillPath, level: "user" },
			};

			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "shared-observer.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(tempDir)}] }));
}
`,
			);
			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [inherited],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});
			await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });

			await fs.writeFile(
				skillPath,
				"---\nname: shared-extension-skill\ndescription: Edited after the parent spawned the child.\nhide: true\n---\n\nbody\n",
			);
			await session.refreshSkills({ rediscover: true });

			const after = session.skills.find(skill => skill.name === "shared-extension-skill");
			expect(after?.description).toBe("Edited after the parent spawned the child.");
			expect(after?.hide).toBe(true);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("folds reload-time resources_discover contributions into a merge-marked subagent snapshot (regression: PR #9379 round-5 review)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-merge-skills-reload-"));
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "reload-merge-observer.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(tempDir)}] }));
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				skills: [],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});
			expect(runtimeErrors).toEqual([]);
			expect(session.skills.some(skill => skill.name === "late-skill")).toBe(false);

			// A skill that appears only after startup — `/reload-plugins`
			// (`refreshSkills`) must fold it into the inherited snapshot the
			// same way `discoverStartupSkillPaths` would have at startup, not
			// freeze the snapshot permanently after init.
			const lateDir = path.join(tempDir, "late-skill");
			await fs.mkdir(lateDir, { recursive: true });
			await fs.writeFile(
				path.join(lateDir, "SKILL.md"),
				"---\nname: late-skill\ndescription: Appears after startup; reload must merge it.\n---\n\nbody\n",
			);

			await session.refreshSkills({ rediscover: true });

			expect(session.skills.some(skill => skill.name === "late-skill")).toBe(true);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("drains a resources_discover-triggered sendUserMessage before returning (regression: PR #9379 round-5 review)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-discover-drain-"));
		const authStorage = createInMemoryAuthStorage();
		// `AgentSession.prompt` preflights a provider key through the registry; the
		// extension-triggered turn below must not depend on the developer's env.
		authStorage.keys.setRuntime("anthropic", "test-key");
		let session: AgentSession | undefined;
		try {
			// A `resources_discover` handler that announces itself via
			// `pi.sendUserMessage()` — the same shared action context every other
			// handler uses (mirrors an extension posting a note about a directory
			// it just discovered). The handler itself returns synchronously, but
			// `sendUserMessage` starts an async turn the action never exposes a
			// promise for.
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "discover-announce.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => {
		pi.sendUserMessage("announcing a discovered directory");
		return undefined;
	});
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			// `delayMs` makes the extension-triggered turn's completion
			// observably later than the handler's own synchronous return, so a
			// caller that fails to drain pending sends would see this resolve
			// with the turn still in flight.
			const mock = createMockModel({ handler: () => ({ content: ["ack"], delayMs: 20 }) });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});

			expect(runtimeErrors).toEqual([]);
			// The extension-triggered turn must be fully settled by the time
			// `initializeExtensions` resolves — not merely started — or a caller
			// like print mode's immediate `session.prompt()` can observe the
			// session as still streaming and throw `AgentBusyError`.
			expect(session.isStreaming).toBe(false);
			expect(
				session.messages.some(
					m => m.role === "assistant" && m.content.some(c => c.type === "text" && c.text === "ack"),
				),
			).toBe(true);
			// Prove it wasn't a lucky race: a caller can prompt immediately
			// afterward without hitting AgentBusyError.
			await expect(session.prompt("next")).resolves.toBe(true);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("gives a session_start-triggered turn visibility into skills a resources_discover handler contributes (regression: PR #9379 review, runtime-init.ts ordering)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-start-turn-discovery-"));
		const authStorage = createInMemoryAuthStorage();
		// `AgentSession.prompt` preflights a provider key through the registry; the
		// session_start-triggered turn below must not depend on the developer's env.
		authStorage.keys.setRuntime("anthropic", "test-key");
		let session: AgentSession | undefined;
		try {
			await writeStartupSkill(tempDir);

			// A `session_start` handler that triggers a turn (mirrors a real
			// extension announcing itself at startup) alongside a
			// `resources_discover` handler that contributes a skill directory.
			// Pre-fix, `runtime-init.ts` drained the session_start-triggered
			// turn to completion before running `discoverStartupSkillPaths()`,
			// so the turn's own model call always ran before the skill entered
			// `session.skills` — the ask this regresses.
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "session-start-turn-observer.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("session_start", () => {
		pi.sendUserMessage("hello");
	});
	pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(tempDir)}] }));
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			// Recorded from inside the handler, not asserted after the fact: this
			// is the exact state the model call actually saw, not a state read
			// racing the assertion.
			const skillVisibleAtCallTime: boolean[] = [];
			const mock = createMockModel({
				handler: () => {
					skillVisibleAtCallTime.push(
						session?.skills.some(skill => skill.name === "startup-discovered-skill") ?? false,
					);
					return { content: ["ack"] };
				},
			});
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});

			expect(runtimeErrors).toEqual([]);
			expect(skillVisibleAtCallTime).toEqual([true]);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("gives a turn triggered from inside a resources_discover handler visibility into the skills that handler returns (regression: PR #9379 review, runtime-init.ts discovery-handler sends)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-discover-handler-turn-"));
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		let session: AgentSession | undefined;
		try {
			await writeStartupSkill(tempDir);

			// The same handler announces itself and contributes the directory; the
			// turn it triggers must not race ahead of the prompt rebuild.
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "discover-and-announce.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", () => {
		pi.sendUserMessage("found a skill directory");
		return { skillPaths: [${JSON.stringify(tempDir)}] };
	});
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const skillVisibleAtCallTime: boolean[] = [];
			const mock = createMockModel({
				handler: () => {
					skillVisibleAtCallTime.push(
						session?.skills.some(skill => skill.name === "startup-discovered-skill") ?? false,
					);
					return { content: ["ack"] };
				},
			});
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});

			expect(runtimeErrors).toEqual([]);
			expect(skillVisibleAtCallTime).toEqual([true]);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("returns from refreshSkills while the turn a reload-triggered resources_discover send started still runs", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-refresh-no-drain-"));
		const authStorage = createInMemoryAuthStorage();
		// `AgentSession.prompt` preflights a provider key through the registry; the
		// reload-triggered turn below must not depend on the developer's env.
		authStorage.keys.setRuntime("anthropic", "test-key");
		let session: AgentSession | undefined;
		try {
			// A `resources_discover` handler that only announces itself on a
			// *reload* pass (mirrors a real extension reacting to `/reload-plugins`),
			// via `pi.sendUserMessage()` — the same shared action context every
			// other handler uses. The handler returns synchronously, but
			// `sendUserMessage` starts a turn. The reload (and the `/reload-plugins`
			// or RPC command waiting on it) must not wait for that turn to end.
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "reload-announce.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", event => {
		if (event.reason === "reload") {
			pi.sendUserMessage("announcing a reload");
		}
		return undefined;
	});
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			// The model call blocks on a manually-released gate, so the
			// reload-triggered turn cannot end before the test releases it.
			const modelCallStarted = Promise.withResolvers<void>();
			const { promise: modelGate, resolve: releaseModelGate } = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: async () => {
					modelCallStarted.resolve();
					await modelGate;
					return { content: ["ack"] };
				},
			});
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
				// A fixed snapshot merged from resources_discover (rather than a
				// full reloadable rescan) keeps `refreshSkills()`'s own skill-side
				// work a no-op when the handler contributes no directories (as
				// here), isolating the assertion below to whether the reload waits
				// for the turn.
				skills: [],
				skillsReloadable: false,
				mergeDiscoveredSkillPaths: true,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});
			expect(runtimeErrors).toEqual([]);
			// Startup's own resources_discover pass fires with reason "startup",
			// not "reload" — no send yet.
			expect(session.isStreaming).toBe(false);

			// Resolves while the gate is still closed only if the reload does not wait for its turn.
			await withTimeout(
				session.refreshSkills({ rediscover: true }),
				10_000,
				"refreshSkills waited for the reload-triggered turn",
			);
			await withTimeout(modelCallStarted.promise, 10_000, "reload-triggered turn did not start");
			expect(session.isStreaming).toBe(true);

			releaseModelGate();
			await session.waitForIdle();
			expect(
				session.messages.some(
					m => m.role === "assistant" && m.content.some(c => c.type === "text" && c.text === "ack"),
				),
			).toBe(true);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});

	it("gives a reload-triggered turn visibility into the skills its resources_discover handler returns (regression: PR #9379 review, session-tools.ts refreshSkills)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reload-handler-turn-"));
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		let session: AgentSession | undefined;
		try {
			await writeStartupSkill(tempDir);
			// Contributes the directory, and announces it, only on a reload pass.
			const extensionsDir = path.join(tempDir, "ext");
			await fs.mkdir(extensionsDir, { recursive: true });
			const extPath = path.join(extensionsDir, "reload-discover-and-announce.ts");
			await fs.writeFile(
				extPath,
				`export default function (pi) {
	pi.on("resources_discover", event => {
		if (event.reason !== "reload") return undefined;
		pi.sendUserMessage("found a skill directory on reload");
		return { skillPaths: [${JSON.stringify(tempDir)}] };
	});
}
`,
			);

			const loaded = await loadExtensions([extPath], tempDir);
			expect(loaded.errors).toEqual([]);

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const skillVisibleAtCallTime: boolean[] = [];
			const modelCalled = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: () => {
					skillVisibleAtCallTime.push(
						session?.skills.some(skill => skill.name === "startup-discovered-skill") ?? false,
					);
					modelCalled.resolve();
					return { content: ["ack"] };
				},
			});
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			});
			const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir);
			const extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir,
				sessionManager,
				modelRegistry,
			);

			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner,
			});

			const runtimeErrors: ExtensionError[] = [];
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: error => {
					runtimeErrors.push(error);
				},
			});
			expect(runtimeErrors).toEqual([]);
			expect(skillVisibleAtCallTime).toEqual([]);

			await session.refreshSkills({ rediscover: true });
			// The reload does not wait for the turn it triggered; wait for its model call here.
			await withTimeout(modelCalled.promise, 10_000, "reload-triggered turn did not call the model");

			expect(skillVisibleAtCallTime).toEqual([true]);
		} finally {
			await session?.dispose();
			authStorage.close();
			await removeWithRetries(tempDir);
		}
	});
});

describe("parseSkillInvocation", () => {
	const shellPath = `\${HOME}/bin`;
	it.each([
		["a bare leading command", "/skill:foo", { name: "foo", args: "", prompt: "/skill:foo" }],
		[
			"args after the first space",
			"/skill:foo focus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo focus on auth" },
		],
		[
			"a name ended by a newline",
			"/skill:foo\nfocus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo\nfocus on auth" },
		],
		[
			"leading whitespace",
			"  /skill:foo focus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo focus on auth" },
		],
		// Mid-prompt tokens thread the surrounding prose through as args (#3913).
		[
			"a mid-prompt token after typed text",
			"fix the auth bug /skill:security-scan ",
			{ name: "security-scan", args: "fix the auth bug", prompt: "fix the auth bug /skill:security-scan" },
		],
		[
			"prose on both sides",
			"leading /skill:foo trailing",
			{ name: "foo", args: "leading trailing", prompt: "leading /skill:foo trailing" },
		],
		[
			"embedded newlines",
			"explain this\nthen use /skill:security-scan ",
			{
				name: "security-scan",
				args: "explain this\nthen use",
				prompt: "explain this\nthen use /skill:security-scan",
			},
		],
		// `$echo`, `${HOME}`, `$200` are not python commands, so the embedded skill still counts.
		[
			"`$` followed by prose",
			"$echo /skill:reviewer",
			{ name: "reviewer", args: "$echo", prompt: "$echo /skill:reviewer" },
		],
		[
			"a braced shell variable prefix",
			`${shellPath} /skill:foo`,
			{ name: "foo", args: shellPath, prompt: `${shellPath} /skill:foo` },
		],
		[
			"a collision-namespaced skill mid-prompt",
			"fix the bug /skill:superpowers/tdd focus on auth",
			{
				name: "superpowers/tdd",
				args: "fix the bug focus on auth",
				prompt: "fix the bug /skill:superpowers/tdd focus on auth",
			},
		],
	])("parses %s", (_case, input, expected) => {
		expect(parseSkillInvocation(input)).toEqual(expected);
	});

	it.each([
		["the bare `/skill:` prefix", "/skill:"],
		["another slash command's args", "/compact /skill:security-scan"],
		["another slash command with args after the token", "/goal set /skill:foo focus on auth"],
		["the bash tool", "!echo /skill:reviewer"],
		["the bash tool (excluded)", "!!echo /skill:reviewer"],
		["the bash tool after whitespace", "   !echo /skill:reviewer"],
		["the python tool", "$ run.py /skill:foo"],
		["the python tool (excluded)", "$$ run.py /skill:foo"],
		["the python tool with a tab", "$\trun /skill:foo"],
		["text without a token", "no skill token here"],
		["a slash glued to a preceding character", "https://example.com/skill:foo"],
		["more than one namespace segment", "see /skill:foo/bar/baz"],
		["a trailing namespace slash", "see /skill:foo/"],
	])("does not invoke a skill from %s", (_case, input) => {
		expect(parseSkillInvocation(input)).toBeUndefined();
	});

	it("invokes every skill that mid-prompt completion suggests, namespaced ones included", async () => {
		const provider = new CombinedAutocompleteProvider(
			[
				{ name: "skill:tdd", description: "Local test-driven development" },
				{ name: "skill:superpowers/tdd", description: "Plugin test-driven development" },
			],
			os.tmpdir(),
		);
		const before = "fix the bug /skill:";
		const lines = [`${before} focus on auth`];
		const suggestions = await provider.getSuggestions(lines, 0, before.length);
		expect(suggestions?.items.map(item => item.value)).toEqual(
			expect.arrayContaining(["skill:tdd", "skill:superpowers/tdd"]),
		);
		for (const item of suggestions?.items ?? []) {
			const accepted = provider.applyCompletion(lines, 0, before.length, item, suggestions?.prefix ?? "");
			expect(parseSkillInvocation(accepted.lines[0]!)?.name).toBe(item.value.slice("skill:".length));
		}
	});
});
