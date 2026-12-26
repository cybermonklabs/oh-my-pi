/**
 * A model's row on another API is another route (`isSameServingRoute`): it reads another history, another provider
 * session and another prompt cache. These cases pin that identity where plan mode decides whether a model switch is
 * needed at all — the `plan` role transition, the restore at plan exit, the restore after a failed exit, and the
 * approval slider's "this tier is the restore" index. In each, gpt-5's row on Responses and its row on chat
 * completions share provider and id, and differ in API.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ResolvedModelRoleValue } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	resolvePlanModelTransition,
	restoredPlanCycleIndex,
} from "@oh-my-pi/pi-coding-agent/plan-mode/model-transition";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ResolvedRoleModel } from "@oh-my-pi/pi-tui/overlays/model-picker";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

/** `model`'s row on `api`: the same provider and id, another route. */
function onApi(model: Model, api: Api): Model {
	return { ...model, api } as Model;
}

const GPT5 = bundled("openai", "gpt-5");
const GPT5_COMPLETIONS = onApi(GPT5, "openai-completions");
const SONNET = bundled("anthropic", "claude-sonnet-4-5");

/** The `plan` role resolved to `model`, with `thinkingLevel` named explicitly when given. */
function resolved(model: Model | undefined, thinkingLevel?: ThinkingLevel): ResolvedModelRoleValue {
	return {
		model,
		thinkingLevel: thinkingLevel ?? ThinkingLevel.Medium,
		explicitThinkingLevel: thinkingLevel !== undefined,
	} as ResolvedModelRoleValue;
}

describe("the plan model transition keys a route by its API", () => {
	it("switches to the plan role's row of the active model on another API", () => {
		expect(resolvePlanModelTransition(GPT5_COMPLETIONS, resolved(GPT5), false)).toEqual({
			kind: "apply",
			model: GPT5,
			thinkingLevel: undefined,
			deferred: false,
		});
	});

	it("defers that switch while the session streams", () => {
		expect(resolvePlanModelTransition(GPT5_COMPLETIONS, resolved(GPT5), true)).toEqual({
			kind: "apply",
			model: GPT5,
			thinkingLevel: undefined,
			deferred: true,
		});
	});

	it("stays on the route it serves when the plan role names it, as before (control)", () => {
		expect(resolvePlanModelTransition(GPT5, resolved(GPT5), false)).toEqual({ kind: "none" });
		expect(resolvePlanModelTransition(GPT5, resolved(GPT5, ThinkingLevel.High), false)).toEqual({
			kind: "thinking",
			thinkingLevel: ThinkingLevel.High,
		});
	});
});

describe("the approval slider's restore index keys a route by its API", () => {
	const entry = (model: Model, overrides: Partial<ResolvedRoleModel> = {}): ResolvedRoleModel =>
		({ role: "default", model, explicitThinkingLevel: false, ...overrides }) as ResolvedRoleModel;

	it("does not read a tier on another API of the restored model as the restore", () => {
		expect(restoredPlanCycleIndex([entry(GPT5)], { model: GPT5_COMPLETIONS })).toBe(-1);
	});

	it("reads the tier on the restored model's own route as the restore (control)", () => {
		expect(restoredPlanCycleIndex([entry(SONNET), entry(GPT5)], { model: GPT5 })).toBe(1);
	});

	it("keeps a tier whose own thinking level differs out of the restore, as before (control)", () => {
		const tier = entry(GPT5, { explicitThinkingLevel: true, thinkingLevel: ThinkingLevel.High });
		expect(restoredPlanCycleIndex([tier], { model: GPT5, thinkingLevel: ThinkingLevel.Low })).toBe(-1);
		expect(restoredPlanCycleIndex([tier], { model: GPT5, thinkingLevel: ThinkingLevel.High })).toBe(0);
	});
});

describe("plan mode moves the session between two rows of one model", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let mode: InteractiveMode;

	beforeAll(async () => {
		await initTheme();
		tempDir = TempDir.createSync("@pi-route-identity-plan-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		// The `plan` role resolves over the registry's rows: gpt-5 as the catalog lists it, on Responses.
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [GPT5]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		const settings = Settings.isolated({});
		settings.setModelRole("plan", `${GPT5.provider}/${GPT5.id}`);
		const streamFn: StreamFn = () => {
			throw new Error("No test stream configured");
		};
		session = new AgentSession({
			agent: new Agent({
				// The session serves gpt-5 on chat completions, the row discovery gave it.
				initialState: { model: GPT5_COMPLETIONS, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn,
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, new EventBus());
	});

	afterEach(async () => {
		mode?.stop();
		await session?.dispose();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** The API the session's requests go out on. */
	const servingApi = (): string | undefined => (session.requestedModel ?? session.model)?.api;

	it("enters on the plan role's row and restores the row it came from at exit", async () => {
		expect(servingApi()).toBe("openai-completions");

		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		expect(servingApi()).toBe("openai-responses");

		await mode.handlePlanModeCommand();

		expect(mode.planModeEnabled).toBe(false);
		expect(servingApi()).toBe("openai-completions");
	});

	it("puts the plan row back when a failed exit rolls plan mode back", async () => {
		await mode.handlePlanModeCommand();
		expect(servingApi()).toBe("openai-responses");

		// The exit restores the pre-plan row and then fails, so plan mode is rolled back: its row must come back
		// with it, which a selector-only comparison reads as already in place.
		const setModelTemporary = session.setModelTemporary.bind(session);
		let failed = false;
		vi.spyOn(session, "setModelTemporary").mockImplementation(async (model, thinkingLevel) => {
			await setModelTemporary(model, thinkingLevel);
			if (failed) return;
			failed = true;
			throw new Error("plan exit failed after the model moved");
		});

		await expect(mode.handlePlanModeCommand()).rejects.toThrow("plan exit failed after the model moved");

		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(servingApi()).toBe("openai-responses");
	});
});
