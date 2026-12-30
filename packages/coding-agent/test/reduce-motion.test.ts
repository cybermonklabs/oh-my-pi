import { afterEach, describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { createModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/model-browser-source";
import {
	cfgDisplayReduceMotion,
	cfgDisplayShimmer,
	cfgFrameInterval,
	cfgMotionResolved,
	cfgTuiMaxFps,
	cfgTuiSpinnerInterval,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createLiveBoard, type LiveBoardOutput } from "@oh-my-pi/pi-coding-agent/modes/view-model/chrome/live-board";
import { MCPAddWizardModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/mcp-add-wizard-model";
import { resetProviderAutoRefreshGuard } from "@oh-my-pi/pi-coding-agent/ui/overlays/pickers/model-hub-state";
import { createSurface, jsx, signal, type SurfaceTemplate } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createCleanseStatusBoard } from "../src/cleanse/cli-board";
import { mcpConnectingBlock } from "../src/modes/controllers/mcp-blocks";
import { MCPAddWizard } from "../src/ui/overlays/panels/mcp-add-wizard";
import { ModelHub } from "../src/ui/overlays/pickers/model-hub";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { firstOfKind } from "./helpers/layer-terminal";

/** A wait that is still going on when the test ends. */
const pending = () => new Promise<never>(() => {});

/** A screen with a spinner, how a user gets it to show, and the text that is then on it. */
interface Sign {
	readonly template: () => SurfaceTemplate;
	readonly text: string;
	open?(term: TestTerminal): Promise<void>;
}

const SIGNS: Readonly<Record<string, () => Sign>> = {
	"the connection wait of /mcp": () => ({
		template: () => ({ dock: mcpConnectingBlock("linear", () => undefined) }),
		text: 'Connecting to "linear"...',
	}),
	"the health check of the MCP add wizard": () => {
		const connections = [() => Promise.reject(new Error("401 Unauthorized")), pending];
		const oauth = {
			authorizationUrl: "https://auth.example.com/authorize",
			tokenUrl: "https://auth.example.com/token",
			scopes: "read",
		};
		const model = new MCPAddWizardModel(
			{
				validateServerName: () => undefined,
				analyzeAuthError: () => ({ requiresAuth: true, authType: "oauth", oauth }),
				discoverOAuthEndpoints: async () => null,
				fetchResourceMetadataScopes: async () => undefined,
			},
			{
				onComplete: () => {},
				onCancel: () => {},
				onTestConnection: () => connections.shift()!(),
				onOAuth: async () => ({ credentialId: "cred-1" }),
			},
			{ theme: () => loadThemeSync("dark") },
			{ initialName: "linear" },
		);
		return {
			template: () => ({ layer: MCPAddWizard({ model }) }),
			text: "Checking server connection...",
			async open(term) {
				term.focus(term.surface.layer()[0]!);
				term.press("down");
				term.press("enter");
				term.type("https://mcp.example.com/mcp");
				term.press("enter");
				// The refused connection, the sign-in and the start of the health check.
				for (let i = 0; i < 30; i++) await Promise.resolve();
			},
		};
	},
	"the refresh of a provider in the model picker": () => {
		const models = ["prov-a", "prov-b"].map(provider =>
			buildModel({
				id: "model",
				name: "model",
				api: "ollama-chat",
				provider,
				baseUrl: "https://example.com",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 1024,
			}),
		);
		return {
			template: () => ({
				layer: ModelHub({
					source: createModelBrowserSource(Settings.isolated()),
					registry: {
						getError: () => undefined,
						getAvailable: () => models,
						getAll: () => models,
						authStorage: { keys: { source: () => undefined }, credentials: { list: () => [] } },
						getDiscoverableProviders: () => [],
						getProviderDiscoveryState: () => undefined,
						find: () => undefined,
						refreshIfStale: async () => false,
						refreshProvider: pending,
					},
					scopedModels: [],
					callbacks: { onAssign: () => true, onUnassign: () => {}, onCancel: () => {} },
					terminalRows: () => 30,
				}),
			}),
			text: "refreshing model list",
			async open(term) {
				term.focus(firstOfKind(term.surface.layer()[0]!, "picker"));
				term.press("down");
			},
		};
	},
};

afterEach(() => {
	vi.useRealTimers();
	resetProviderAutoRefreshGuard();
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

	it.each(Object.entries(SIGNS))("draws %s still, and turns it again when motion is back", async (_name, sign) => {
		vi.useFakeTimers();
		const theme = loadThemeSync("dark");
		setCurrentTheme(theme);
		const settings = Settings.isolated();
		cfgDisplayReduceMotion.override(settings, "on");
		const spinnerInterval = signal(cfgMotionResolved.get(settings).spinnerInterval);
		const { template, text, open } = sign();
		const term = createTestTerminal(template, { columns: 100, rows: 30, theme, spinnerInterval });
		/** What stands on the screen now, 80 ms later and 160 ms later. */
		const screens = () =>
			[0, 80, 80].map(ms => {
				vi.advanceTimersByTime(ms);
				term.tick(ms);
				return term.screen().join("\n");
			});
		try {
			await open?.(term);
			const still = screens();
			expect(still[0]).toContain(text);
			expect(still[1]).toBe(still[0]!);
			expect(still[2]).toBe(still[0]!);

			cfgDisplayReduceMotion.override(settings, "off");
			spinnerInterval.set(cfgMotionResolved.get(settings).spinnerInterval);
			expect(new Set(screens()).size).toBe(3);
		} finally {
			term.dispose();
		}
	});

	it.each([
		["omp bench", (output: LiveBoardOutput) => createLiveBoard(spinner => [`${spinner} running`], output)],
		[
			"omp cleanse",
			(output: LiveBoardOutput) => {
				const board = createCleanseStatusBoard(output);
				board.phase("Resolving model");
				return board;
			},
		],
	])("keeps the live board of %s still once its settings are loaded", async (_name, open) => {
		await Settings.init({ inMemory: true });
		vi.useFakeTimers();
		const written: string[] = [];
		const output = { isTTY: true, columns: 80, rows: 24, write: (text: string) => written.push(text) > 0 };
		const board = open(output);
		/** What three repaints in a row write. */
		const repaints = () =>
			[80, 80, 80].map(ms => {
				vi.advanceTimersByTime(ms);
				return Bun.stripANSI(written.at(-1)!);
			});
		try {
			expect(new Set(repaints()).size).toBe(3);
			cfgDisplayReduceMotion.override(Settings.instance, "on");
			const still = repaints();
			expect(still[0]).toMatch(/running|Resolving model/);
			expect(new Set(still).size).toBe(1);
		} finally {
			board.close();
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
