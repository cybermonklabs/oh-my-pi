/**
 * A quit while a turn is still being prepared: an extension's `before_agent_start` handler runs, and the agent does not
 * stream yet. The quit has to end that turn as it ends one that streams: no request leaves the disposed session, and
 * the quit does not wait for an answer to it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** How long a quit waits for a run that does not end (`POST_PROMPT_DRAIN_TIMEOUT_MS`). */
const QUIT_DRAIN_MS = 5_000;

describe("AgentSession.dispose while a turn is being prepared", () => {
	let cleanup = new AsyncDisposableStack();

	afterEach(async () => {
		const used = cleanup;
		cleanup = new AsyncDisposableStack();
		await used.disposeAsync();
	});

	it("sends no request from the disposed session, and does not wait for an answer", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled Anthropic model");
		const dir = cleanup.adopt(TempDir.createSync("@omp-dispose-prepared-"), created => created.removeSync());
		const auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
		auth.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(auth, dir.join("models.yml"));
		const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));

		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("before_agent_start", async () => {
					preparing.resolve();
					await prepared.promise;
				});
			},
			dir.path(),
			new EventBus(),
			runtime,
			"held-preparation",
		);

		const answer = Promise.withResolvers<void>();
		const requests: Array<{ disposed: boolean }> = [];
		const mock = createMockModel({
			handler: async () => {
				requests.push({ disposed: session.isDisposed });
				await answer.promise;
				return { content: ["late"] };
			},
		});
		const session: AgentSession = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				convertToLlm,
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry,
			extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), sessionManager, modelRegistry),
		});

		const sent = session
			.sendCustomMessage({ customType: "card", content: "words", display: true }, { triggerTurn: true })
			.catch(() => false);
		await preparing.promise;

		const startedAt = performance.now();
		const disposed = session.dispose();
		prepared.resolve();
		await disposed;
		const tookMs = performance.now() - startedAt;
		answer.resolve();
		await sent;

		console.log(`the quit took ${tookMs.toFixed(0)} ms; requests from the disposed session: ${requests.length}`);
		expect({ requests, waitedForAnswer: tookMs >= QUIT_DRAIN_MS }).toEqual({ requests: [], waitedForAnswer: false });
	}, 30_000);
});
