import { afterEach, describe, expect, it, vi } from "bun:test";
import * as capabilities from "@oh-my-pi/pi-coding-agent/capability";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	answer,
	continuesCachedPrompt,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	textOf,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

/** The gateway's claude-opus-5-5 and the claude-fable-5-2 a model fallback switches to. */
const MODELS_YML = `${gatewayModelsYml()}      - {id: claude-fable-5-2, name: Claude Fable 5.2, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`;

/** The Model line of `system`, a request's system prompt. */
const MODEL_LINE = /- Model: (\S+)/;

/**
 * The model `request` was sent to. `mockGatewayFetch` records each request's whole parsed body, and `MessagesRequest`
 * lists only the fields the other rows read, so the `model` field is read through an `in` check.
 */
function sentTo(request: MessagesRequest): unknown {
	return "model" in request ? request.model : undefined;
}

/**
 * A session on the gateway's claude-opus-5-5 under `settings`, beside the claude-fable-5-2 a row switches or falls back
 * to.
 */
async function opusSession(tempDir: TempDir, settings: Settings) {
	await Bun.write(tempDir.join("models.yml"), MODELS_YML);
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const opus = modelRegistry.find("anthropic", "claude-opus-5-5");
	const fable = modelRegistry.find("anthropic", "claude-fable-5-2");
	if (!opus || !fable) throw new Error("Expected the gateway's claude-opus-5-5 and claude-fable-5-2");
	const { session } = await createAgentSession({
		...gatewaySessionOptions(tempDir),
		sessionManager: SessionManager.inMemory(tempDir.path()),
		authStorage,
		modelRegistry,
		settings,
		model: opus,
		contextFiles: [],
		skills: [],
	});
	return { session, fable, authStorage };
}

/**
 * Holds the first discovery of the capability `id` after `arm()` until `release()`: the render of a prompt rebuild
 * waits there. `held` settles once a discovery waits.
 */
function holdDiscovery(id: string) {
	const loadCapability = capabilities.loadCapability;
	const held = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let armed = false;
	vi.spyOn(capabilities, "loadCapability").mockImplementation(async (capability, options) => {
		if (capability === id && armed) {
			armed = false;
			held.resolve();
			await released.promise;
		}
		return await loadCapability(capability, options);
	});
	return {
		held: held.promise,
		arm() {
			armed = true;
		},
		release() {
			released.resolve();
		},
	};
}

describe("system prompt after a model change on a prefix-bound model", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends the first request on the new model with the prompt rebuilt for it", async () => {
		using tempDir = TempDir.createSync("@pi-model-change-cache-prefix-");
		await Bun.write(tempDir.join("models.yml"), MODELS_YML);
		const registryMutation = Promise.withResolvers<void>();
		// The rebuild for the new model waits for a registry mutation in flight; a request it did not wait for lets it go.
		const gateway = mockGatewayFetch(turn => {
			if (turn === 2) registryMutation.resolve();
			return answer(turn);
		});
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const opus = modelRegistry.find("anthropic", "claude-opus-5-5");
		const fable = modelRegistry.find("anthropic", "claude-fable-5-2");
		if (!opus || !fable) throw new Error("Expected the gateway's claude-opus-5-5 and claude-fable-5-2");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			model: opus,
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("first");
			// An extension's turn-end handler switches the model (a model fallback after a refusal) while the next
			// prompt is on its way, and the prompt rebuild for the new model is still running when that prompt starts.
			void session.runToolRegistryMutation(() => registryMutation.promise);
			const modelChanged = Promise.withResolvers<void>();
			const unsubscribe = session.subscribe(event => {
				if (event.type === "model_changed") modelChanged.resolve();
			});
			const switched = session.setModel(fable);
			await modelChanged.promise;
			unsubscribe();
			// A request that waits for the rebuild emits nothing until it is sent, so only a timer can end the mutation
			// the rebuild waits behind; a request that does not wait ends it as it is sent.
			void Bun.sleep(1_000).then(() => registryMutation.resolve());
			await session.prompt("second");
			await switched;
			await session.prompt("third");

			const [, second, third] = gateway.requests;
			if (!second || !third) throw new Error("Expected three requests");
			expect(withoutCacheControl(third.system)).toContain("claude-fable-5-2");
			// The model change ended the cached prompt's span; the second request on the new model reads all of the first.
			expect(continuesCachedPrompt(second, third)).toBe(true);
		} finally {
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}
	}, 30_000);

	it("uses the new model after an old-model rebuild commits across the switch", async () => {
		using tempDir = TempDir.createSync("@pi-model-change-render-model-");
		const gateway = mockGatewayFetch(turn => answer(turn));
		const discovery = holdDiscovery("system-prompt");
		const { session, fable, authStorage } = await opusSession(
			tempDir,
			Settings.isolated({ "providers.cacheRetention": "long" }),
		);
		try {
			// Nothing else waits in the tool-registry queue, so the rebuild below is the render that is held.
			await session.runToolRegistryMutation(async () => undefined);
			const unsubscribe = session.subscribe(event => {
				if (event.type === "model_changed" && session.model?.id === fable.id) discovery.release();
			});
			// Hold discovery after the render reads its Model line. The switch writes the new model before this render
			// commits, then waits for that commit through think-tool reconciliation before checking whether to rebuild.
			discovery.arm();
			const rebuild = session.refreshBaseSystemPrompt();
			try {
				await withTimeout(discovery.held, 10_000, "The rebuild did not reach the system-prompt file discovery");
				await session.setModel(fable);
				await rebuild;
				await session.prompt("first");

				expect(gateway.requests.map(sentTo)).toEqual(["claude-fable-5-2"]);
				expect(MODEL_LINE.exec(textOf(gateway.requests[0]?.system))?.[1]).toBe("anthropic/claude-fable-5-2");
			} finally {
				discovery.release();
				await rebuild;
				unsubscribe();
			}
		} finally {
			discovery.release();
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}
	}, 30_000);

	it("keeps the primary Model line when a pre-hop rebuild finishes after a same-layout fallback", async () => {
		using tempDir = TempDir.createSync("@pi-model-change-hop-render-model-");
		const gateway = mockGatewayFetch(turn =>
			turn === 1
				? Response.json(
						{ error: { code: "overloaded_error", message: "Service unavailable: overloaded" } },
						{ status: 503, headers: { "x-should-retry": "false" } },
					)
				: answer(turn),
		);
		const discovery = holdDiscovery("rules");
		const { session, fable, authStorage } = await opusSession(
			tempDir,
			Settings.isolated({
				"providers.cacheRetention": "long",
				"retry.enabled": true,
				"retry.modelFallback": true,
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 1,
				"retry.fallbackChains": { default: ["anthropic/claude-fable-5-2"] },
			}),
		);
		try {
			// Nothing else waits in the tool-registry queue, so the rebuild below is the render that is held.
			await session.runToolRegistryMutation(async () => undefined);
			const unsubscribe = session.subscribe(event => {
				if (event.type === "model_changed" && session.model?.id === fable.id) discovery.release();
			});
			// Hold discovery before the old renderer reads the model. The fallback writes its model, then waits for
			// this render to commit before checking whether to rebuild.
			discovery.arm();
			const rebuild = session.refreshBaseSystemPrompt();
			try {
				await withTimeout(discovery.held, 10_000, "The rebuild did not reach the rule discovery");
				// The primary is overloaded: the turn hops to the fallback while the rebuild waits.
				await session.prompt("first");
				await rebuild;

				expect(gateway.requests.map(sentTo)).toEqual(["claude-opus-5-5", "claude-fable-5-2"]);
				// The rebuild started on the primary, so it renders the primary's Model line, which the hop keeps.
				expect(gateway.requests.map(request => MODEL_LINE.exec(textOf(request.system))?.[1])).toEqual([
					"anthropic/claude-opus-5-5",
					"anthropic/claude-opus-5-5",
				]);
			} finally {
				discovery.release();
				await rebuild;
				unsubscribe();
			}
		} finally {
			discovery.release();
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}
	}, 30_000);
});
