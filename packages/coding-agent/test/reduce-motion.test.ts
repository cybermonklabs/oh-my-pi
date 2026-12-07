import { afterEach, describe, expect, it } from "bun:test";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import {
	cfgDisplayReduceMotion,
	cfgDisplayShimmer,
	cfgFrameInterval,
	cfgMotionResolved,
	cfgTuiMaxFps,
	cfgTuiSpinnerInterval,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createSurface, jsx } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

afterEach(() => {
	clearOmpExtensionCliRoots();
	resetSettingsForTest();
});

describe("reduce motion", () => {
	it("freezes rendered spinners without changing their theme or reading the animation clock", () => {
		const settings = Settings.isolated();
		const theme = loadThemeSync("dark");
		const initial = cfgMotionResolved.get(settings);
		const env = staticEnvironment(theme, {
			now: 0,
			spinnerInterval: initial.spinnerInterval,
			reduceMotion: !initial.effects,
		});
		const surface = createSurface(() => ({ dock: jsx("spinner", {}) }));
		try {
			const spinner = surface.dock()[0]!;
			const first = renderBlock(spinner, 20, { env });
			env.setNow(80);
			expect(renderBlock(spinner, 20, { env }).rows).not.toEqual(first.rows);

			cfgDisplayReduceMotion.override(settings, "on");
			const motion = cfgMotionResolved.get(settings);
			env.setSpinnerInterval(motion.spinnerInterval);
			env.setReduceMotion(!motion.effects);
			const frozen = renderBlock(spinner, 20, { env });
			expect(frozen.rows).toEqual(first.rows);
			env.setNow(1_000);
			expect(renderBlock(spinner, 20, { env })).toBe(frozen);
		} finally {
			surface.dispose();
		}
	});

	it("overrides explicit animation settings and restores them when disabled", () => {
		const settings = Settings.isolated();
		cfgTuiSpinnerInterval.override(settings, 80);
		cfgDisplayShimmer.override(settings, "kitt");
		cfgDisplayReduceMotion.override(settings, "on");
		expect(cfgMotionResolved.get(settings)).toEqual({
			spinnerInterval: 0,
			titleSpinnerInterval: 0,
			shimmer: "disabled",
			effects: false,
		});
		cfgDisplayReduceMotion.override(settings, "strict");
		expect(cfgFrameInterval.get(settings)).toBe(250);
		cfgTuiMaxFps.override(settings, 1);
		expect(cfgFrameInterval.get(settings)).toBe(1_000);
		cfgDisplayReduceMotion.override(settings, "off");
		expect(cfgMotionResolved.get(settings)).toEqual({
			spinnerInterval: 80,
			titleSpinnerInterval: 80,
			shimmer: "kitt",
			effects: true,
		});
		cfgTuiMaxFps.override(settings, 30);
		expect(cfgFrameInterval.get(settings)).toBe(1000 / 30);
	});

	it("rejects unsupported CLI levels without consuming them as a prompt", () => {
		expect(() => parseArgs(["--reduce-motion", "quiet", "hello"])).toThrow("Invalid --reduce-motion value");
	});

	it("makes --reduce-motion override the configured level for only the launched session", async () => {
		const authStorage = createInMemoryAuthStorage();
		const settings = Settings.isolated({
			"marketplace.autoUpdate": "off",
		});
		cfgDisplayReduceMotion.set(settings, "strict");
		const argv = ["--reduce-motion", "on", "--print", "hello"];
		const parsed = parseArgs(argv);
		Object.assign(parsed, {
			noExtensions: true,
			noSkills: true,
			noRules: true,
			noTools: true,
			noLsp: true,
			noSession: true,
		});
		let observedOptions: CreateAgentSessionOptions | undefined;

		try {
			await expect(
				runRootCommand(parsed, argv, {
					discoverAuthStorage: async () => authStorage,
					settings,
					createAgentSession: async options => {
						observedOptions = options;
						throw new Error("stop after session options");
					},
				}),
			).rejects.toThrow("stop after session options");
		} finally {
			authStorage.close();
		}

		expect(observedOptions?.settings && cfgDisplayReduceMotion.get(observedOptions.settings)).toBe("on");
		cfgDisplayReduceMotion.clearOverride(settings);
		expect(cfgDisplayReduceMotion.get(settings)).toBe("strict");
	});
});
