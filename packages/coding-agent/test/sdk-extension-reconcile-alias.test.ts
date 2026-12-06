import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { cfgDisabledExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { __saveDirsForTests, getProjectDir, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { restoreEnvValue } from "./helpers/settings-test-state";
import { clearDiscoveryCaches } from "./helpers/tcodingagen30-discovery-plugins";

const ROOT_ENV_KEYS = [
	"OMP_PROFILE",
	"PI_PROFILE",
	"PI_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"OMP_CONFIG_ROOT",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
] as const;

const ALIAS_TOOL = `export default api => api.registerTool({
	name: "alias_probe", label: "Alias probe", description: "Reports that it ran.",
	parameters: api.typebox.Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "ran" }] }),
});`;

const SPELLINGS = ["canonical path", "dot-segment", "symlink"] as const;
type Spelling = (typeof SPELLINGS)[number];

/** How many loaded extensions are the file at `real`, whatever path spelling loaded them. */
async function bindingsOf(session: AgentSession, real: string): Promise<number> {
	const loaded = session.extensionRunner?.getLoadedExtensions() ?? [];
	const reals = await Promise.all(loaded.map(extension => fs.realpath(extension.resolvedPath).catch(() => "")));
	return reals.filter(candidate => candidate === real).length;
}

/** Real paths of the extension sources the session forwards to the subagents it spawns. */
function forwardedReals(session: AgentSession): Promise<string[]> {
	return Promise.all(
		(session.extensionPaths ?? []).map(forwardedPath => fs.realpath(forwardedPath).catch(() => forwardedPath)),
	);
}

describe("live extension reconcile with a second spelling of a discovered file", () => {
	let kit: LeanSessionKit;
	let restoreDirs: () => void;
	let originalProjectDir: string;
	let originalCwd: string;
	let savedEnv: (string | undefined)[];

	/** Writes the project extension; returns its real path and the path the caller passes in `spelling`. */
	async function writeProjectExtension(spelling: Spelling): Promise<{ callerPath: string; real: string }> {
		const file = kit.dir.join(".omp", "extensions", "alias.ts");
		await Bun.write(file, ALIAS_TOOL);
		let callerPath = file;
		if (spelling === "dot-segment") {
			callerPath = path.join(kit.dir.path(), ".omp", "extensions") + `${path.sep}.${path.sep}alias.ts`;
		} else if (spelling === "symlink") {
			const link = kit.dir.join("linked-extensions");
			await fs.symlink(path.dirname(file), link, "dir");
			callerPath = path.join(link, "alias.ts");
		}
		return { callerPath, real: await fs.realpath(file) };
	}

	beforeEach(() => {
		originalProjectDir = getProjectDir();
		originalCwd = process.cwd();
		restoreDirs = __saveDirsForTests();
		savedEnv = ROOT_ENV_KEYS.map(key => process.env[key]);
		for (const key of ROOT_ENV_KEYS) delete process.env[key];
		kit = new LeanSessionKit("@omp-extension-alias-");
		vi.spyOn(os, "homedir").mockReturnValue(kit.dir.join("home"));
		setAgentDir(kit.dir.path());
		setProjectDir(kit.dir.path());
		clearDiscoveryCaches();
	});

	afterEach(async () => {
		try {
			await kit.disposeSessions();
		} finally {
			closeExtensionParseCacheForTests();
			clearDiscoveryCaches();
			vi.restoreAllMocks();
			ROOT_ENV_KEYS.forEach((key, index) => restoreEnvValue(key, savedEnv[index]));
			restoreDirs();
			setProjectDir(originalProjectDir);
			process.chdir(originalCwd);
			await kit[Symbol.asyncDispose]();
		}
	});

	// `additionalExtensionPaths` goes through startup discovery; `preloadedExtensionPaths` skips it and loads the path as given.
	for (const input of ["additionalExtensionPaths", "preloadedExtensionPaths"] as const) {
		for (const spelling of SPELLINGS) {
			it(`binds a project extension once when the caller passed it in ${input} through a ${spelling}`, async () => {
				const { callerPath, real } = await writeProjectExtension(spelling);
				const session = await kit.start({
					settings: Settings.isolated({}),
					disableExtensionDiscovery: false,
					[input]: [callerPath],
					toolNames: ["read"],
				});
				expect(await bindingsOf(session, real)).toBe(1);

				await session.refreshProjectScope();

				expect(await bindingsOf(session, real)).toBe(1);
				const forwarded = await forwardedReals(session);
				expect(forwarded.filter(candidate => candidate === real)).toHaveLength(1);
			});

			it(`governs an extension passed in ${input} through a ${spelling} as its canonical path`, async () => {
				const { callerPath, real } = await writeProjectExtension(spelling);
				const settings = Settings.isolated({});
				const session = await kit.start({
					settings,
					disableExtensionDiscovery: false,
					[input]: [callerPath],
					toolNames: ["read"],
				});
				expect(session.getAllToolNames()).toContain("alias_probe");

				// `disabledExtensions` names the file. An explicitly passed file bypasses that list. A preloaded copy
				// of a discovered file is governed by it: suspended, and not inherited by subagents, until enabled again.
				cfgDisabledExtensions.set(settings, ["extension-module:alias"]);
				await session.refreshProjectScope();
				const stillActive = input === "additionalExtensionPaths";
				expect(await bindingsOf(session, real)).toBe(1);
				expect(session.getAllToolNames().includes("alias_probe")).toBe(stillActive);
				const forwardedWhileDisabled = await forwardedReals(session);
				expect(forwardedWhileDisabled.filter(candidate => candidate === real)).toHaveLength(stillActive ? 1 : 0);

				cfgDisabledExtensions.set(settings, []);
				await session.refreshProjectScope();
				expect(await bindingsOf(session, real)).toBe(1);
				expect(session.getAllToolNames()).toContain("alias_probe");
				const forwardedWhenEnabled = await forwardedReals(session);
				expect(forwardedWhenEnabled.filter(candidate => candidate === real)).toHaveLength(1);
			});
		}
	}
});
