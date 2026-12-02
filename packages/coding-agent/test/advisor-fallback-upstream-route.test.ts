/**
 * Contract: an advisor's fallback walk keys a model as its cooldown does, by model and upstream
 * route (`formatModelStringWithRouting`). Another route of the same provider and id is another
 * candidate, so an advisor whose route fails goes on on the other route its chain names.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const WAIT_MS = 4_000;

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

const MAIN = bundled("openai", "gpt-4o-mini");
const ROUTED = bundled("openrouter", "z-ai/glm-4.7");
const FAILING_ROUTE = `${ROUTED.provider}/${ROUTED.id}@cerebras`;
const OTHER_ROUTE = `${ROUTED.provider}/${ROUTED.id}@chutes`;

describe("advisor fallback walk across upstream routes", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(MAIN.provider, "test-key");
		authStorage.keys.setRuntime(ROUTED.provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		modelRegistry.clearSuppressedSelectors();
	});

	it("goes on on another upstream route of the same model when its route fails", async () => {
		const advisorMock = createMockModel();
		const requestedRoutes: string[] = [];
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: MAIN, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: createMockModel({ handler: { content: ["Primary complete"] } }).stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"advisor.syncBacklog": "1",
			"retry.baseDelayMs": 1,
			"retry.fallbackChains": { advisor: [OTHER_ROUTE] },
		});
		settings.setModelRole("advisor", FAILING_ROUTE);
		const advised = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorTools: [],
			advisorStreamFn: (model, context, options) => {
				const route = formatModelStringWithRouting(model);
				requestedRoutes.push(route);
				if (route === FAILING_ROUTE) advisorMock.push({ throw: "overloaded_error: provider returned error 503" });
				else advisorMock.push({ content: ["advisor ok"] });
				return advisorMock.stream(model, context, options);
			},
		});
		session = advised;
		const fellBack = Promise.withResolvers<void>();
		advised.subscribe(event => {
			if (event.type === "retry_fallback_succeeded") fellBack.resolve();
		});
		expect(advised.setAdvisorEnabled(true)).toBe(true);

		await advised.prompt("Review this turn");
		await advised.waitForIdle();
		await withTimeout(fellBack.promise, WAIT_MS, "The advisor did not go on on the other route");

		expect(requestedRoutes[0]).toBe(FAILING_ROUTE);
		expect(requestedRoutes.at(-1)).toBe(OTHER_ROUTE);
		expect(modelRegistry.isSelectorSuppressed(FAILING_ROUTE)).toBe(true);
		expect(modelRegistry.isSelectorSuppressed(OTHER_ROUTE)).toBe(false);
	});
});
