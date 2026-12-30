import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { type RawSettings, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as modelHubModule from "@oh-my-pi/pi-tui/overlays/model-hub";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../../helpers/settings-test-state";
import { mintCommitPointWriter } from "@oh-my-pi/pi-coding-agent/config/selection-settings";

/** Model roles and the default effort take a selection settings writer: the session commit point's (INFRA-3570). */
const selectionWriter = mintCommitPointWriter();

const model = (id: string) => getBundledModel("anthropic", id) as Model;

// Settings writes made through the model hub, driven through the controller's real hub callbacks.
describe("SelectorController model hub writes", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let state: SettingsTestState | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-selector-model-writes-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		restoreSettingsTestState(state);
		state = undefined;
		await session?.dispose();
		session = undefined;
		authStorage.close();
		AgentStorage.close();
		// SQLite keeps agent.db open until GC finalizes its statements; Windows cannot delete an open file.
		Bun.gc(true);
		tempDir.removeSync();
	});

	function start(settings: Settings, initial: Model): { controller: SelectorController; showError: () => unknown } {
		const live = new AgentSession({
			agent: new Agent({ initialState: { model: initial, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			obfuscator: new SecretObfuscator([]),
		});
		session = live;
		const showError = vi.fn();
		const controller = new SelectorController(
			createInteractiveModeContext({
				session: live,
				settings,
				ui: { showOverlay: () => ({ hide: () => {}, setHidden: () => {}, isHidden: () => false }) },
				keybindings: { getKeys: () => [], getDisplayString: () => "" },
				showError,
			}),
		);
		return { controller, showError };
	}

	function openModelHub(controller: SelectorController): modelHubModule.ModelHubCallbacks {
		let callbacks: modelHubModule.ModelHubCallbacks | undefined;
		vi.spyOn(modelHubModule, "ModelHubComponent").mockImplementation(function (...args: unknown[]) {
			callbacks = args[4] as modelHubModule.ModelHubCallbacks;
			return { refreshAfterExternalMutation: () => {}, dispose: () => {} };
		} as never);
		controller.showModelSelector();
		if (!callbacks) throw new Error("model hub was not opened");
		return callbacks;
	}

	it.each(["global", "project", "shadowed global", "shadowed project"] as const)(
		"assigns the %s default in one selection commit",
		async placement => {
			const agentDir = tempDir.join("agent");
			const cwd = tempDir.path();
			const target = "anthropic/claude-opus-4-5";
			const original = "anthropic/claude-sonnet-4-5";
			const scope = placement.endsWith("project") ? "project" : "global";
			const overlayPath = tempDir.join("overlay.yml");
			if (placement === "shadowed global") {
				await Bun.write(tempDir.join(".omp", "config.yml"), YAML.stringify({ modelRoles: { default: original } }));
			}
			if (placement === "shadowed project") {
				await Bun.write(overlayPath, YAML.stringify({ modelRoles: { default: original } }));
			}
			const settings = await Settings.init({
				agentDir,
				cwd,
				overrides: { modelRoleStorage: placement === "global" ? "global" : "project" },
				configFiles: placement === "shadowed project" ? [overlayPath] : [],
			});
			const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
			const generation = session!.publishedSelection.generation;
			const observed: unknown[] = [];
			const stop = settings.onEffectiveChange([cfgModelRoles], () => {
				observed.push([session!.publishedSelection.generation, session!.model?.id]);
			});
			try {
				const hub = openModelHub(controller);
				expect(await hub.onAssign(model("claude-opus-4-5"), "default", undefined, target, scope)).toBe(true);
				expect(showError).not.toHaveBeenCalled();
				expect(session!.publishedSelection.generation).toBe(generation + 1);
				const shadowed = placement.startsWith("shadowed");
				expect(session!.model?.id).toBe(shadowed ? "claude-sonnet-4-5" : "claude-opus-4-5");
				expect(
					scope === "project" ? settings.getProjectModelRole("default") : settings.getGlobalModelRole("default"),
				).toBe(target);
				expect(observed).toEqual(shadowed ? [] : [[generation + 1, "claude-opus-4-5"]]);
			} finally {
				stop();
			}
		},
	);

	it("assigns and clears a non-default role through one selection per edit", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { controller } = start(settings, model("claude-sonnet-4-5"));
		const generation = session!.publishedSelection.generation;
		const observed: unknown[] = [];
		const stop = settings.onEffectiveChange([cfgModelRoles], () => {
			observed.push([session!.publishedSelection.generation, settings.getModelRole("slow"), session!.model?.id]);
		});
		try {
			const hub = openModelHub(controller);
			const selector = "anthropic/claude-opus-4-5";
			expect(await hub.onAssign(model("claude-opus-4-5"), "slow", undefined, selector)).toBe(true);
			await hub.onUnassign("slow");
			expect(observed).toEqual([
				[generation + 1, "anthropic/claude-opus-4-5", "claude-sonnet-4-5"],
				[generation + 2, undefined, "claude-sonnet-4-5"],
			]);
		} finally {
			stop();
		}
	});

	it("clears a default with no saved fallback in a role-only selection", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		settings.setModelRole(selectionWriter, "default", "anthropic/claude-sonnet-4-5");
		const { controller } = start(settings, model("claude-sonnet-4-5"));
		const generation = session!.publishedSelection.generation;
		await openModelHub(controller).onUnassign("default");
		expect(settings.getModelRole("default")).toBeUndefined();
		expect(session!.model?.id).toBe("claude-sonnet-4-5");
		expect(session!.publishedSelection.generation).toBe(generation + 1);
	});

	it("saves only the edited fallback chain, never the chains a --config overlay supplies", async () => {
		const agentDir = tempDir.join("agent");
		const overlayPath = tempDir.join("overlay.yml");
		await Bun.write(overlayPath, YAML.stringify({ retry: { fallbackChains: { smol: ["overlay/cheap"] } } }));
		// The global instance, as in the app: the hub's status text reads the global settings.
		const settings = await Settings.init({ agentDir, cwd: tempDir.path(), configFiles: [overlayPath] });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));

		openModelHub(controller).onFallbackChainChange?.("slow", ["user/slow-fallback"]);
		await settings.flush();

		expect(showError).not.toHaveBeenCalled();
		const saved = YAML.parse(await Bun.file(path.join(agentDir, "config.yml")).text()) as RawSettings;
		expect(saved).toEqual({ retry: { fallbackChains: { slow: ["user/slow-fallback"] } } });
	});

	it("switches the session to the project default when its already-assigned chip is picked", async () => {
		const agentDir = tempDir.join("agent");
		await Bun.write(
			tempDir.join(".omp", "config.yml"),
			YAML.stringify({ modelRoles: { default: "anthropic/claude-opus-4-5" } }),
		);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		// The session moved off the configured default earlier (an in-session pick).
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));

		// The hub shows the project default as assigned, so picking it sends unassign.
		await openModelHub(controller).onUnassign("default");

		expect(showError).not.toHaveBeenCalled();
		expect(session?.model?.id).toBe("claude-opus-4-5");
	});

	it("clears a project default in the same selection that starts serving the global fallback", async () => {
		const settings = await Settings.init({
			agentDir: tempDir.join("agent"),
			cwd: tempDir.path(),
			overrides: { modelRoleStorage: "project" },
		});
		settings.setModelRole(selectionWriter, "default", "anthropic/claude-opus-4-5");
		settings.setProjectModelRole(selectionWriter, "default", "anthropic/claude-sonnet-4-5");
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const observed: unknown[] = [];
		const stop = settings.onEffectiveChange([cfgModelRoles], () => {
			const generation = session!.publishedSelection.generation;
			observed.push([settings.getModelRole("default"), session!.model?.id, generation]);
		});
		try {
			await openModelHub(controller).onUnassign("default");
			expect(showError).not.toHaveBeenCalled();
			expect(observed).toEqual([["anthropic/claude-opus-4-5", "claude-opus-4-5", 1]]);
			expect(settings.getProjectModelRole("default")).toBeUndefined();
		} finally {
			stop();
		}
	});

	it("refreshes the open hub once a confirmed compaction point has moved the model to its extended window", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const registry = session!.modelRegistry;
		const terra = registry.find("openai", "gpt-5.6-terra");
		if (!terra) throw new Error("Expected bundled gpt-5.6-terra");
		const refreshed = Promise.withResolvers<number | null | undefined>();
		vi.spyOn(modelHubModule, "ModelHubComponent").mockImplementation(function (...args: unknown[]) {
			const callbacks = args[4] as modelHubModule.ModelHubCallbacks;
			queueMicrotask(() => {
				expect(callbacks.onCompactionPointChange?.(terra, "400k", true)).toBeUndefined();
			});
			return {
				// The window the hub would re-read when it refreshes.
				refreshAfterExternalMutation: () =>
					refreshed.resolve(registry.find("openai", "gpt-5.6-terra")?.contextWindow),
				dispose: () => {},
			};
		} as never);
		controller.showModelSelector();

		expect(await refreshed.promise).toBe(1_050_000);
		expect(showError).not.toHaveBeenCalled();
	});
});
