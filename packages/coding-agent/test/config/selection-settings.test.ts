import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-ai";
import { cfgCycleOrder, cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import type { SettingValueOf } from "@oh-my-pi/pi-coding-agent/config/registry";
import {
	type IsolatedSettings,
	isSelectionSetting,
	mintCommitPointWriter,
	mintConfigCliWriter,
	mintMirrorWriter,
	mintSetupCliWriter,
	mintSpawnOverlayWriter,
	mintStartupWriter,
	type SelectionSetting,
	type SelectionSettingsWriter,
} from "@oh-my-pi/pi-coding-agent/config/selection-settings";
import { Settings, withWriterlessSelectionWritesRefusedForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

type ModelRoles = SettingValueOf<typeof cfgModelRoles>;
type DefaultThinkingLevel = SettingValueOf<typeof cfgDefaultThinkingLevel>;

const SONNET = "anthropic/claude-sonnet-4-5";
const SONNET_46 = "anthropic/claude-sonnet-4-6";
const OPUS = "anthropic/claude-opus-4-5";

const REFUSED = /is a selection setting: only a selection settings writer writes it/;
const NOT_MINTED = /is a selection setting: its writer was not minted by config\/selection-settings/;
const SEED_REFUSED = /the isolated-seed writer writes only a Settings\.isolated\(\) instance/;

/** An instance that is not isolated: an overlay of an isolated instance is not isolated itself. */
function plainSettings(): Settings {
	return Settings.isolated().overlay();
}

/** The handles as phase P7a types them: without the phase-P2 writer-less bridge. */
const roles: SelectionSetting<ModelRoles, "modelRoles"> = cfgModelRoles;
const effort: SelectionSetting<DefaultThinkingLevel, "defaultThinkingLevel"> = cfgDefaultThinkingLevel;

describe("selection settings", () => {
	it("registers model roles and the default thinking level as selection settings", () => {
		expect(isSelectionSetting(cfgModelRoles)).toBe(true);
		expect(isSelectionSetting(cfgDefaultThinkingLevel)).toBe(true);
		expect(isSelectionSetting(cfgCycleOrder)).toBe(false);
	});

	// Each `@ts-expect-error` is checked by `check:types`: the call must not compile. With the directive standing in
	// for a cast, the same call must throw at run time while writer-less writes are refused.
	it("each generic handle method refuses a selection setting at compile time and, cast, at run time", () => {
		const settings = plainSettings();
		withWriterlessSelectionWritesRefusedForTest(() => {
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				roles.set(settings, { default: OPUS });
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				roles.override(settings, { default: OPUS });
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				roles.unset(settings);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				roles.setEntry(settings, "default", OPUS);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				roles.setMember(settings, "default", { member: true });
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				roles.pinDefault(settings);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				roles.clearOverride(settings);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				effort.set(settings, Effort.Low);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				effort.override(settings, Effort.Low);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting takes no generic write
				effort.pinDefault(settings);
			}).toThrow(REFUSED);
		});
		expect(cfgModelRoles.get(settings)).toEqual({});
		expect(settings.getProvenance(cfgModelRoles)).toBe("default");
		expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("default");
	});

	it("each generic Settings write refuses a selection setting at compile time and, cast, at run time", () => {
		const settings = plainSettings();
		withWriterlessSelectionWritesRefusedForTest(() => {
			expect(() => {
				// @ts-expect-error a selection setting needs the form with its writer first
				settings.writeValue(cfgModelRoles, { default: OPUS }, "global");
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting needs the form with its writer first
				settings.writeValue(cfgDefaultThinkingLevel, Effort.Low, "override");
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting needs the form with its writer first
				settings.unsetGlobalValue(cfgDefaultThinkingLevel);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting needs the form with its writer first
				settings.writeEntry(cfgModelRoles, "default", OPUS);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting needs the form with its writer first
				settings.writeMember(cfgModelRoles, "default", { member: true });
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting needs the form with its writer first
				settings.pinDefaultValue(cfgDefaultThinkingLevel);
			}).toThrow(REFUSED);
			expect(() => {
				// @ts-expect-error a selection setting needs the form with its writer first
				settings.clearOverrideValue(cfgModelRoles);
			}).toThrow(REFUSED);
		});
		expect(cfgModelRoles.get(settings)).toEqual({});
		expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("default");
	});

	it("refuses a writer that config/selection-settings did not mint", () => {
		const settings = plainSettings();
		const forged = { holder: "session-commit-point" } as unknown as SelectionSettingsWriter;
		withWriterlessSelectionWritesRefusedForTest(() => {
			expect(() => cfgModelRoles.write(forged, settings, { default: OPUS })).toThrow(NOT_MINTED);
			expect(() => cfgDefaultThinkingLevel.writeOverride(forged, settings, Effort.Low)).toThrow(NOT_MINTED);
			expect(() => settings.setModelRole(forged, "default", OPUS)).toThrow(NOT_MINTED);
			expect(() => settings.overrideModelRoles(forged, { default: OPUS })).toThrow(NOT_MINTED);
			expect(() => settings.writeValue(forged, cfgModelRoles, { default: OPUS }, "global")).toThrow(NOT_MINTED);
		});
		expect(cfgModelRoles.get(settings)).toEqual({});
		expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("default");
	});

	it.each([
		["session-commit-point", mintCommitPointWriter],
		["startup-overrides", mintStartupWriter],
		["spawn-overlay", mintSpawnOverlayWriter],
		["settings-mirror", mintMirrorWriter],
		["setup-cli", mintSetupCliWriter],
		["config-cli", mintConfigCliWriter],
	] as const)("the %s writer writes through every writer-taking method", (holder, mint) => {
		const settings = plainSettings();
		const writer = mint();
		expect(writer.holder).toBe(holder);
		withWriterlessSelectionWritesRefusedForTest(() => {
			cfgModelRoles.write(writer, settings, { default: OPUS });
			expect(settings.getGlobalModelRole("default")).toBe(OPUS);
			cfgModelRoles.writeEntry(writer, settings, "smol", SONNET);
			expect({ ...cfgModelRoles.get(settings) }).toEqual({ default: OPUS, smol: SONNET });
			cfgModelRoles.writeOverride(writer, settings, { default: SONNET_46 });
			expect(settings.getModelRoleProvenance("default")).toBe("runtime");
			expect(settings.getModelRole("default")).toBe(SONNET_46);
			cfgModelRoles.clearOverrideWith(writer, settings);
			expect(settings.getModelRole("default")).toBe(OPUS);
			cfgModelRoles.unsetWith(writer, settings);
			expect(cfgModelRoles.get(settings)).toEqual({});

			cfgDefaultThinkingLevel.write(writer, settings, Effort.Low);
			expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Low);
			cfgDefaultThinkingLevel.unsetWith(writer, settings);
			expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("default");
			cfgDefaultThinkingLevel.pinDefaultWith(writer, settings);
			expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("runtime");
			cfgDefaultThinkingLevel.clearOverrideWith(writer, settings);
			expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("default");

			settings.setModelRole(writer, "slow", OPUS);
			expect(settings.getGlobalModelRole("slow")).toBe(OPUS);
			settings.setProjectModelRole(writer, "plan", SONNET);
			expect(settings.getProjectModelRole("plan")).toBe(SONNET);
			settings.clearProjectModelRole(writer, "plan");
			expect(settings.getProjectModelRole("plan")).toBeUndefined();
			settings.overrideModelRoles(writer, { tiny: SONNET_46 });
			expect(settings.getModelRoleProvenance("tiny")).toBe("runtime");
			expect(settings.getModelRole("tiny")).toBe(SONNET_46);

			settings.writeValue(writer, cfgDefaultThinkingLevel, Effort.Medium, "global");
			expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Medium);
			settings.unsetGlobalValue(writer, cfgDefaultThinkingLevel);
			expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("default");
			settings.pinDefaultValue(writer, cfgDefaultThinkingLevel);
			expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("runtime");
			settings.clearOverrideValue(writer, cfgDefaultThinkingLevel);
			expect(settings.getProvenance(cfgDefaultThinkingLevel)).toBe("default");
			settings.writeEntry(writer, cfgModelRoles, "commit", SONNET);
			expect(settings.getGlobalModelRole("commit")).toBe(SONNET);
			// The mirror's replay writes any setting through the writer form.
			settings.writeMember(writer, cfgCycleOrder, "plan", { member: true });
			expect(cfgCycleOrder.get(settings)).toContain("plan");
		});
	});

	it("isolated seeding writes only on an instance built by Settings.isolated()", () => {
		const isolated = Settings.isolated();
		// A plain instance in the seeding forms: phase P7a's required brand makes the cast necessary.
		const cast = plainSettings() as IsolatedSettings;
		withWriterlessSelectionWritesRefusedForTest(() => {
			isolated.setModelRole("default", OPUS);
			expect(isolated.getGlobalModelRole("default")).toBe(OPUS);
			isolated.setProjectModelRole("plan", SONNET);
			expect(isolated.getProjectModelRole("plan")).toBe(SONNET);
			isolated.clearProjectModelRole("plan");
			expect(isolated.getProjectModelRole("plan")).toBeUndefined();
			isolated.overrideModelRoles({ smol: SONNET_46 });
			expect(isolated.getModelRoleProvenance("smol")).toBe("runtime");
			cfgModelRoles.writeEntry(isolated, "slow", SONNET);
			expect(isolated.getGlobalModelRole("slow")).toBe(SONNET);
			cfgModelRoles.writeOverride(isolated, { default: SONNET });
			expect(isolated.getModelRole("default")).toBe(SONNET);
			cfgModelRoles.clearOverrideWith(isolated);
			expect(isolated.getModelRole("default")).toBe(OPUS);
			cfgModelRoles.unsetWith(isolated);
			expect(isolated.getGlobalModelRole("default")).toBeUndefined();
			cfgModelRoles.write(isolated, { default: SONNET_46 });
			expect(isolated.getGlobalModelRole("default")).toBe(SONNET_46);
			cfgDefaultThinkingLevel.write(isolated, Effort.Low);
			expect(cfgDefaultThinkingLevel.get(isolated)).toBe(Effort.Low);
			cfgDefaultThinkingLevel.unsetWith(isolated);
			cfgDefaultThinkingLevel.pinDefaultWith(isolated);
			expect(isolated.getProvenance(cfgDefaultThinkingLevel)).toBe("runtime");

			expect(() => cast.setModelRole("default", OPUS)).toThrow(REFUSED);
			expect(() => cast.setProjectModelRole("plan", OPUS)).toThrow(REFUSED);
			expect(() => cast.clearProjectModelRole("plan")).toThrow(REFUSED);
			expect(() => cast.overrideModelRoles({ default: OPUS })).toThrow(REFUSED);
			expect(() => cfgModelRoles.write(cast, { default: OPUS })).toThrow(SEED_REFUSED);
			expect(() => cfgModelRoles.writeOverride(cast, { default: OPUS })).toThrow(SEED_REFUSED);
			expect(() => cfgModelRoles.unsetWith(cast)).toThrow(SEED_REFUSED);
			expect(() => cfgModelRoles.writeEntry(cast, "default", OPUS)).toThrow(SEED_REFUSED);
			expect(() => cfgModelRoles.pinDefaultWith(cast)).toThrow(SEED_REFUSED);
			expect(() => cfgModelRoles.clearOverrideWith(cast)).toThrow(SEED_REFUSED);
			expect(() => cfgDefaultThinkingLevel.write(cast, Effort.Low)).toThrow(SEED_REFUSED);
		});
		expect(cfgModelRoles.get(cast)).toEqual({});
		expect(cast.getProvenance(cfgDefaultThinkingLevel)).toBe("default");
	});

	// Phase P2 is additive: until phase P7a turns the assert on, the writer-less forms still write; P7a drops this row.
	it("phase P2: the writer-less forms still write while writer-less writes are allowed", () => {
		const settings = plainSettings();
		cfgModelRoles.set(settings, { default: OPUS });
		settings.setModelRole("smol", SONNET);
		cfgDefaultThinkingLevel.set(settings, Effort.Low);
		expect({ ...cfgModelRoles.get(settings) }).toEqual({ default: OPUS, smol: SONNET });
		expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Low);
	});

	it("holdChangeListeners delivers the held changes as one batch when the last hold closes", () => {
		const settings = Settings.isolated();
		const writer = mintCommitPointWriter();
		const seen: string[] = [];
		const effortSeenByRoleListener: unknown[] = [];
		const stop = settings.onEffectiveChange([cfgModelRoles, cfgDefaultThinkingLevel], setting => {
			seen.push(setting.id);
			if (setting === cfgModelRoles) effortSeenByRoleListener.push(cfgDefaultThinkingLevel.get(settings));
		});

		const hold = settings.holdChangeListeners();
		settings.setModelRole(writer, "default", OPUS);
		settings.setModelRole(writer, "smol", SONNET);
		cfgDefaultThinkingLevel.write(writer, settings, Effort.Low);
		expect(seen).toEqual([]);
		// Reads are not held.
		expect(settings.getModelRole("smol")).toBe(SONNET);
		hold[Symbol.dispose]();
		expect(seen).toEqual(["modelRoles", "defaultThinkingLevel"]);
		// The role listener already reads the effort written after the roles: no observer sees half the batch.
		expect(effortSeenByRoleListener).toEqual([Effort.Low]);

		const outer = settings.holdChangeListeners();
		const inner = settings.holdChangeListeners();
		cfgDefaultThinkingLevel.write(writer, settings, Effort.Medium);
		inner[Symbol.dispose]();
		inner[Symbol.dispose]();
		expect(seen).toHaveLength(2);
		outer[Symbol.dispose]();
		expect(seen).toEqual(["modelRoles", "defaultThinkingLevel", "defaultThinkingLevel"]);

		cfgDefaultThinkingLevel.write(writer, settings, Effort.Minimal);
		expect(seen).toHaveLength(4);
		stop();
	});
});

describe("Settings.previewLayered", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let cwd: string;
	let overlayPath: string;

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-selection-preview-");
		agentDir = tempDir.join("agent");
		cwd = tempDir.join("project");
		overlayPath = tempDir.join("overlay.yml");
		for (const dir of [agentDir, cwd]) fs.mkdirSync(dir, { recursive: true });
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
		AgentStorage.close();
		// SQLite keeps agent.db open until GC finalizes its statements; Windows cannot delete an open file.
		Bun.gc(true);
		tempDir.removeSync();
	});

	it("resolves a higher layer's value over a planned lower write and writes nothing", async () => {
		const configPath = path.join(agentDir, "config.yml");
		const seeded = { modelRoles: { plan: SONNET_46 }, defaultThinkingLevel: Effort.High };
		await Bun.write(configPath, YAML.stringify(seeded));
		// Opus is planned globally while the --config overlay still decides the default role (model-presets.test.ts
		// "reports roles a higher layer still decides"), and a runtime override decides the default effort.
		await Bun.write(overlayPath, YAML.stringify({ modelRoles: { default: SONNET } }));
		const settings = await Settings.loadIsolated({
			agentDir,
			cwd,
			configFiles: [overlayPath],
			overrides: { defaultThinkingLevel: Effort.Minimal },
		});
		await settings.flush();
		const config = await Bun.file(configPath).text();
		const before = { global: settings.getGlobalSettings(), project: settings.getProjectSettings() };
		const notified: string[] = [];
		const stop = settings.onEffectiveChange([cfgModelRoles, cfgDefaultThinkingLevel], setting => {
			notified.push(setting.id);
		});

		const preview = settings.previewLayered({
			roles: [
				{ role: "default", value: OPUS, scope: "global" },
				{ role: "smol", value: SONNET_46, scope: "global" },
				{ role: "plan", value: undefined, scope: "global" },
				{ role: "slow", value: OPUS, scope: "project" },
			],
			defaultEffort: Effort.Low,
		});

		expect(preview.getModelRole("default")).toBe(SONNET);
		expect(preview.getModelRoleProvenance("default")).toBe("overlay");
		expect(preview.getGlobalModelRole("default")).toBe(OPUS);
		expect(preview.getModelRole("smol")).toBe(SONNET_46);
		expect(preview.getModelRole("plan")).toBeUndefined();
		expect(preview.getProjectModelRole("slow")).toBe(OPUS);
		expect(cfgDefaultThinkingLevel.get(preview)).toBe(Effort.Minimal);
		expect(preview.getGlobalSettings().defaultThinkingLevel).toBe(Effort.Low);
		const unset = settings.previewLayered({ defaultEffort: null });
		expect(unset.getGlobalSettings().defaultThinkingLevel).toBeUndefined();

		expect(settings.getGlobalSettings()).toEqual(before.global);
		expect(settings.getProjectSettings()).toEqual(before.project);
		expect(settings.getModelRole("smol")).toBeUndefined();
		expect(settings.getModelRole("plan")).toBe(SONNET_46);
		expect(settings.getGlobalModelRole("default")).toBeUndefined();
		expect(notified).toEqual([]);
		await settings.flush();
		expect(await Bun.file(configPath).text()).toBe(config);
		stop();
	});
});
