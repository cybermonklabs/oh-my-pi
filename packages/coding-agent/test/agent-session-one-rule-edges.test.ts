/**
 * Contract: every turn begins where a prompt's does, by the one rule for every fallback: on the
 * primary once its cooldown has ended, else on the first model of its chain that is not cooling,
 * waiting for the soonest cooldown only when every model is cooling.
 *
 * - A turn an idle extension message starts (`triggerTurn`) whose turn start an abort ends, or
 *   whose usage preflight a fail-closed reserve policy refuses, keeps its message in the session,
 *   whichever way it was sent, and the sender learns that no turn ran.
 * - An IRC wake and an idle background delivery start their turns as a prompt does.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelString } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

const PRIMARY = bundled("anthropic", "claude-sonnet-4-5");
const FALLBACK = bundled("anthropic", "claude-opus-4-5");
const HOUR_MS = 60 * 60 * 1000;

describe("the turn start of turns a prompt does not start", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		modelRegistry.clearSuppressedSelectors();
	});

	/** A session on PRIMARY whose chain names FALLBACK; `requested` records each model request. */
	function startSession(extraSettings: Record<string, unknown> = {}) {
		const requested: string[] = [];
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: PRIMARY, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requested.push(formatModelString(model));
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.modelFallback": true,
			"retry.fallbackChains": { [formatModelString(PRIMARY)]: [formatModelString(FALLBACK)] },
			...extraSettings,
		});
		settings.setModelRole("default", formatModelString(PRIMARY));
		const sessionManager = SessionManager.inMemory();
		const live = new AgentSession({ agent, sessionManager, settings, modelRegistry });
		session = live;
		return { live, sessionManager, requested };
	}

	describe("an idle extension message whose turn start an abort ends", () => {
		it.each([
			{ caller: "default", deliverAs: undefined },
			{ caller: "nextTurn", deliverAs: "nextTurn" },
			{ caller: "aside", deliverAs: "aside" },
		] as const)("keeps the message in the session ($caller)", async ({ deliverAs }) => {
			const { live, sessionManager, requested } = startSession();
			// Every model of the chain is cooling, so the turn start waits for the soonest cooldown.
			modelRegistry.suppressSelector(formatModelString(PRIMARY), Date.now() + HOUR_MS);
			modelRegistry.suppressSelector(formatModelString(FALLBACK), Date.now() + HOUR_MS);
			// The turn start reads the cooldowns once its abort is armed, so an abort from then on ends its wait.
			const consulted = Promise.withResolvers<void>();
			const readCooldown = modelRegistry.selectorSuppressedUntil.bind(modelRegistry);
			vi.spyOn(modelRegistry, "selectorSuppressedUntil").mockImplementation(selector => {
				consulted.resolve();
				return readCooldown(selector);
			});

			const sent = live.sendCustomMessage(
				{ customType: "probe", content: "act on the probe", display: false },
				{ triggerTurn: true, ...(deliverAs && { deliverAs }) },
			);
			await consulted.promise;
			await live.abort();

			expect(await sent).toBe(false);
			expect(requested).toEqual([]);
			expect(live.messages.some(message => message.role === "custom" && message.customType === "probe")).toBe(true);
			expect(
				sessionManager.getEntries().some(entry => entry.type === "custom_message" && entry.customType === "probe"),
			).toBe(true);
		});
	});

	describe("round 3, finding 8 (a fail-closed quota denial loses an extension's message): an idle extension message whose usage preflight a fail-closed reserve policy refuses", () => {
		it.each([
			{ caller: "default", deliverAs: undefined },
			{ caller: "nextTurn", deliverAs: "nextTurn" },
			{ caller: "aside", deliverAs: "aside" },
		] as const)("keeps the message in the session and reports no turn ($caller)", async ({ deliverAs }) => {
			const { live, sessionManager, requested } = startSession({
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": "fail-closed",
			});
			vi.spyOn(modelRegistry.authStorage.health, "model").mockResolvedValue({
				state: "depleted",
				accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
			});

			const sent = await live.sendCustomMessage(
				{ customType: "probe", content: "act on the probe", display: false },
				{ triggerTurn: true, ...(deliverAs && { deliverAs }) },
			);
			await live.waitForIdle();

			expect(sent).toBe(false);
			expect(requested).toEqual([]);
			expect(live.messages.some(message => message.role === "custom" && message.customType === "probe")).toBe(true);
			expect(
				sessionManager.getEntries().some(entry => entry.type === "custom_message" && entry.customType === "probe"),
			).toBe(true);
		});
	});

	it("an IRC wake while the model in use is cooling starts on the free model of its chain", async () => {
		const { live, requested } = startSession();
		modelRegistry.suppressSelector(formatModelString(PRIMARY), Date.now() + HOUR_MS);

		expect(await live.deliverIrcMessage({ id: "m1", from: "peer", to: "me", body: "ping", ts: Date.now() })).toBe(
			"woken",
		);
		await live.waitForIdle();

		expect(requested).toEqual([formatModelString(FALLBACK)]);
	});

	it("an idle background delivery while the model in use is cooling starts on the free model of its chain", async () => {
		const { live, requested } = startSession();
		modelRegistry.suppressSelector(formatModelString(PRIMARY), Date.now() + HOUR_MS);
		const owner = live.sessionManager.getSessionId();

		await live.queueLaunchCompletion({
			event: "daemon-completed",
			completionId: "idle-completion",
			owner,
			daemon: {
				name: "worker",
				id: "daemon-id",
				state: "exited",
				createdAt: 1,
				startedAt: 1,
				exitedAt: 2,
				exitCode: 0,
				restartCount: 0,
				outputBytes: 0,
				owner,
				persist: false,
				detached: false,
			},
		});
		await live.waitForIdle();

		expect(requested).toEqual([formatModelString(FALLBACK)]);
	});
});
