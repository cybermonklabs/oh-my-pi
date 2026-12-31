/**
 * A quit while an input's setup waits on its usage check, its image normalization, its bash flush or a step of its
 * pre-prompt compaction ends that setup as abort() ends it: no usage check stays live or starts after the dispose, no
 * compaction or context promotion starts, and an input on its way to the queue goes back to the host instead of being
 * queued.
 */
import { describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { Message, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { answer, gatewayModelsYml, mockGatewayFetch } from "./helpers/anthropic-gateway";
import { type Responder, textStream, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";
import { assistant } from "./helpers/t-agent-session-6";

const healthy: ModelUsageHealth = { state: "healthy", accounts: [] };
const usageAware = { "retry.usageAwareFallback": true };
/** A 1×1 PNG, base64. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";

describe("AgentSession.dispose while an input's setup is held", () => {
	const h = useRetryFallbackHarness();

	it.each(["abort", "dispose"] as const)(
		"%s ends a direct prompt's held usage check",
		async command => {
			const entered = Promise.withResolvers<AbortSignal | undefined>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async (_provider, options) => {
				const aborted = Promise.withResolvers<void>();
				options.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				entered.resolve(options.signal);
				await Promise.race([aborted.promise, release.promise]);
				return healthy;
			});
			const { session, requested } = h.fallback({ settings: usageAware });
			const handedBack: string[] = [];
			session.setPromptDropped(prompt => handedBack.push(prompt.text));
			const run = session.prompt("held direct prompt");
			try {
				const signal = await withTimeout(entered.promise, 5000, "the prompt never reached its usage check");
				await session[command]();
				const checkLiveAfterCommand = signal?.aborted !== true;
				release.resolve();
				await run;
				expect({ checkLiveAfterCommand, handedBack, requested }).toEqual({
					checkLiveAfterCommand: false,
					handedBack: ["held direct prompt"],
					requested: [],
				});
			} finally {
				release.resolve();
				await run.catch(() => {});
			}
		},
		15_000,
	);

	it("starts no usage check for a turn-triggering message held in deferred extension loading", async () => {
		const loading = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		const { session, requested } = h.fallback({ settings: usageAware });
		const health = vi.spyOn(h.registry.authStorage.health, "model").mockResolvedValue(healthy);
		session.setDeferredExtensionLoader(async () => {
			loading.resolve();
			await loaded.promise;
		});
		const sent = session.sendCustomMessage(
			{ customType: "test-wake", content: "parked message", display: true, attribution: "agent" },
			{ triggerTurn: true },
		);
		try {
			await withTimeout(loading.promise, 5000, "the message never waited for deferred extensions");
			await session.dispose();
			loaded.resolve();
			const turnStarted = await sent;
			const kept = session.messages.filter(m => m.role === "custom" && m.customType === "test-wake").length;
			expect({ turnStarted, requested, usageChecks: health.mock.calls.length, kept }).toEqual({
				turnStarted: false,
				requested: [],
				usageChecks: 0,
				kept: 1,
			});
		} finally {
			loaded.resolve();
			await sent.catch(() => {});
		}
	}, 15_000);

	it.each(["abort", "dispose"] as const)(
		"%s hands back a follow-up held in image normalization, and leaves the queue empty",
		async command => {
			const streamStarted = Promise.withResolvers<void>();
			const firstReply = Promise.withResolvers<void>();
			const normalizing = Promise.withResolvers<void>();
			const imagesReady = Promise.withResolvers<void>();
			vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
				if (images?.length) {
					normalizing.resolve();
					await imagesReady.promise;
				}
				return images;
			});
			let replies = 0;
			const respond: Responder = model => {
				replies++;
				if (replies > 1) return textStream(model, "later answer");
				streamStarted.resolve();
				const stream = new AssistantMessageEventStream();
				void firstReply.promise.then(async () => {
					for await (const event of textStream(model, "end first run")) stream.push(event);
				});
				return stream;
			};
			const { session, requested } = h.fallback({ respond });
			const handedBack: string[] = [];
			const queued: string[] = [];
			session.setPromptDropped(prompt => handedBack.push(prompt.text));
			const run = session.prompt("start first run");
			let followUp: Promise<unknown> | undefined;
			try {
				await withTimeout(streamStarted.promise, 5000, "the first stream never opened");
				followUp = session.prompt("held follow-up", {
					streamingBehavior: "followUp",
					images: [{ type: "image", mimeType: "image/png", data: PIXEL }],
					onPromptQueued: () => queued.push("held follow-up"),
				});
				await withTimeout(normalizing.promise, 5000, "the follow-up never reached image normalization");
				const ending = session[command]();
				firstReply.resolve();
				await ending;
				imagesReady.resolve();
				await followUp;
				await run.catch(() => {});
				expect({ handedBack, queued, queueLength: session.agent.peekFollowUpQueue().length }).toEqual({
					handedBack: ["held follow-up"],
					queued: [],
					queueLength: 0,
				});
				// New input after the dispose ended (print mode runs a session again) is taken as before.
				const requestsBefore = requested.length;
				await session.prompt("later prompt");
				await session.waitForIdle();
				expect({ laterRequests: requested.length - requestsBefore, handedBack }).toEqual({
					laterRequests: 1,
					handedBack: ["held follow-up"],
				});
			} finally {
				firstReply.resolve();
				imagesReady.resolve();
				await run.catch(() => {});
				await followUp?.catch(() => {});
			}
		},
		15_000,
	);

	it("queues a follow-up from a callback an earlier prompt left behind, on a session used again after its dispose", async () => {
		const oldStreamOpened = Promise.withResolvers<void>();
		const newStreamOpened = Promise.withResolvers<void>();
		const endOldReply = Promise.withResolvers<void>();
		const endNewReply = Promise.withResolvers<void>();
		const enqueueFromCallback = Promise.withResolvers<void>();
		const queued: string[] = [];
		let replies = 0;
		const respond: Responder = model => {
			replies++;
			if (replies > 2) return textStream(model, "queued answer");
			const stream = new AssistantMessageEventStream();
			const end = replies === 1 ? endOldReply : endNewReply;
			void end.promise.then(async () => {
				for await (const event of textStream(model, "answer")) stream.push(event);
			});
			(replies === 1 ? oldStreamOpened : newStreamOpened).resolve();
			return stream;
		};
		const { session } = h.fallback({ respond });
		let callback: Promise<void> | undefined;
		let reused: Promise<boolean> | undefined;
		const old = session.prompt("old prompt", {
			onPromptAdmitted: () => {
				callback = enqueueFromCallback.promise.then(() =>
					session.followUp("fresh from callback", undefined, { onPromptQueued: () => queued.push("callback") }),
				);
			},
		});
		try {
			await withTimeout(oldStreamOpened.promise, 5000, "the old stream never opened");
			const ending = session.dispose();
			endOldReply.resolve();
			await ending;
			await old;
			if (!callback) throw new Error("the old prompt never left its callback");
			reused = session.prompt("new prompt on the reused session");
			await withTimeout(newStreamOpened.promise, 5000, "the reused session's stream never opened");
			await session.followUp("fresh from caller", undefined, { onPromptQueued: () => queued.push("caller") });
			enqueueFromCallback.resolve();
			await callback;
			expect({ queued, waiting: session.agent.peekFollowUpQueue().length }).toEqual({
				queued: ["caller", "callback"],
				waiting: 2,
			});
		} finally {
			endOldReply.resolve();
			endNewReply.resolve();
			enqueueFromCallback.resolve();
			await Promise.allSettled([old, callback, reused]);
		}
	}, 15_000);
});

describe("AgentSession.dispose while a prompt's bash flush is held", () => {
	// The last turn failed on a context overflow, so the next prompt's setup runs recovery compaction, whose summary
	// requests go to the gateway.
	it.each([
		{ dispose: false, turns: 1, summaries: 1 },
		{ dispose: true, turns: 0, summaries: 0 },
	])(
		"runs recovery compaction only for a setup still current (dispose: $dispose)",
		async expected => {
			using dir = TempDir.createSync("dispose-held-flush-");
			const auth = await AuthStorage.create(":memory:");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml(200_000));
			const registry = new ModelRegistry(auth, dir.join("models.yml"));
			const model = registry.find("anthropic", "claude-opus-5-5")!;
			const gateway = mockGatewayFetch(turn => answer(turn));
			const manager = SessionManager.inMemory();
			const seed: Message[] = [];
			for (let n = 0; n < 5; n++) {
				seed.push({ role: "user", content: "an earlier question ".repeat(400), timestamp: n * 2 + 1 });
				seed.push(assistant(model, "an earlier answer ".repeat(400), 20_000, 1_500));
			}
			seed.push({ role: "user", content: "request before the terminal error", timestamp: 11 });
			seed.push({
				...assistant(model, "", 220_000, 0),
				stopReason: "error",
				errorRequiresCompaction: true,
				errorMessage: "Context window exceeded",
			});
			for (const row of seed) manager.appendMessage(row);
			const mock = createMockModel({ responses: [{ content: ["answer"] }] });
			const session = new AgentSession({
				agent: new Agent({
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: seed },
					streamFn: mock.stream,
				}),
				sessionManager: manager,
				modelRegistry: registry,
				settings: Settings.isolated({
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"retry.enabled": false,
					"contextPromotion.enabled": false,
				}),
			});
			const flushing = Promise.withResolvers<void>();
			const releaseFlush = Promise.withResolvers<void>();
			const disposeDraining = Promise.withResolvers<void>();
			const releaseDispose = Promise.withResolvers<void>();
			const flush = BashRunner.prototype.flushPending;
			vi.spyOn(BashRunner.prototype, "flushPending").mockImplementation(async function (this: BashRunner) {
				flushing.resolve();
				await releaseFlush.promise;
				return flush.call(this);
			});
			// Holds the dispose at its drain, after its abort point, while the flush goes on.
			const waitForIdle = session.agent.waitForIdle.bind(session.agent);
			vi.spyOn(session.agent, "waitForIdle").mockImplementation(async () => {
				if (session.isDisposed) {
					disposeDraining.resolve();
					await releaseDispose.promise;
				}
				return waitForIdle();
			});
			const summarize = compaction.compact;
			let summaries = 0;
			vi.spyOn(compaction, "compact").mockImplementation((...args) => {
				summaries++;
				return summarize(...args);
			});
			const prompting = session.prompt("continue from the saved history");
			let ending: Promise<void> | undefined;
			try {
				await withTimeout(flushing.promise, 5000, "the prompt never reached its bash flush");
				if (expected.dispose) {
					ending = session.dispose();
					await withTimeout(disposeDraining.promise, 5000, "the dispose never reached its drain");
				}
				releaseFlush.resolve();
				await prompting;
				const requested = gateway.requests.length > 0;
				expect({ turns: mock.calls.length, summaries, requested }).toEqual({
					turns: expected.turns,
					summaries: expected.summaries,
					requested: !expected.dispose,
				});
			} finally {
				releaseFlush.resolve();
				releaseDispose.resolve();
				await prompting.catch(() => {});
				await ending;
				await session.dispose();
				auth.close();
				vi.restoreAllMocks();
			}
		},
		15_000,
	);
});

describe("AgentSession.dispose while a promotion target's credential lookup is held", () => {
	// The prompt's setup tries to promote to a larger-context model before it compacts. The lookup of that model's
	// credentials is held across the dispose's abort point and then finds none, so the setup falls through to
	// compaction, whose summary requests go to the gateway.
	const WIDE = "claude-opus-5-5-wide";
	const modelsYml = `${gatewayModelsYml(200_000).replace(
		"contextWindow: 200000,",
		`contextWindow: 200000, contextPromotionTarget: anthropic/${WIDE},`,
	)}      - {id: ${WIDE}, name: Claude Opus 5.5 Wide, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`;
	it.each([
		{ path: "threshold", dispose: false, turns: 1, summaries: 1 },
		{ path: "threshold", dispose: true, turns: 0, summaries: 0 },
		{ path: "recovery", dispose: false, turns: 1, summaries: 1 },
		{ path: "recovery", dispose: true, turns: 0, summaries: 0 },
	] as const)(
		"runs $path compaction only for a setup still current (dispose: $dispose)",
		async expected => {
			using dir = TempDir.createSync("dispose-held-promotion-");
			const auth = await AuthStorage.create(":memory:");
			await Bun.write(dir.join("models.yml"), modelsYml);
			const registry = new ModelRegistry(auth, dir.join("models.yml"));
			const model = registry.find("anthropic", "claude-opus-5-5")!;
			const gateway = mockGatewayFetch(turn => answer(turn));
			const manager = SessionManager.inMemory();
			const seed: Message[] = [];
			for (let n = 0; n < 5; n++) {
				seed.push({ role: "user", content: "an earlier question ".repeat(400), timestamp: n * 2 + 1 });
				seed.push(assistant(model, "an earlier answer ".repeat(400), 20_000, 1_500));
			}
			seed.push({ role: "user", content: "the last request", timestamp: 11 });
			// Threshold: the last turn left the context over the threshold. Recovery: it failed on a context overflow.
			seed.push(
				expected.path === "threshold"
					? assistant(model, "the last answer", 195_000, 1_500)
					: {
							...assistant(model, "", 220_000, 0),
							stopReason: "error",
							errorMessage: "prompt is too long: 220000 tokens > 200000 maximum",
						},
			);
			for (const row of seed) manager.appendMessage(row);
			const mock = createMockModel({ responses: [{ content: ["answer"] }] });
			const session = new AgentSession({
				agent: new Agent({
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: seed },
					streamFn: mock.stream,
				}),
				sessionManager: manager,
				modelRegistry: registry,
				settings: Settings.isolated({
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"retry.enabled": false,
					"contextPromotion.enabled": true,
				}),
			});
			const lookingUp = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const getApiKey = registry.getApiKey.bind(registry);
			let held = false;
			vi.spyOn(registry, "getApiKey").mockImplementation(async (target, ...rest) => {
				if (target.id !== WIDE) return getApiKey(target, ...rest);
				if (!held) {
					held = true;
					lookingUp.resolve();
					await releaseLookup.promise;
				}
				return undefined;
			});
			const disposeDraining = Promise.withResolvers<void>();
			const releaseDispose = Promise.withResolvers<void>();
			// Holds the dispose at its drain, after its abort point, while the lookup goes on.
			const waitForIdle = session.agent.waitForIdle.bind(session.agent);
			vi.spyOn(session.agent, "waitForIdle").mockImplementation(async () => {
				if (session.isDisposed) {
					disposeDraining.resolve();
					await releaseDispose.promise;
				}
				return waitForIdle();
			});
			const summarize = compaction.compact;
			let summaries = 0;
			vi.spyOn(compaction, "compact").mockImplementation((...args) => {
				summaries++;
				return summarize(...args);
			});
			const prompting = session.prompt("continue from the saved history");
			let ending: Promise<void> | undefined;
			try {
				await withTimeout(lookingUp.promise, 5000, "the prompt never looked up the promotion target's key");
				if (expected.dispose) {
					ending = session.dispose();
					await withTimeout(disposeDraining.promise, 5000, "the dispose never reached its drain");
				}
				releaseLookup.resolve();
				await prompting;
				expect({ turns: mock.calls.length, summaries, requests: gateway.requests.length > 0 }).toEqual({
					turns: expected.turns,
					summaries: expected.summaries,
					requests: !expected.dispose,
				});
			} finally {
				releaseLookup.resolve();
				releaseDispose.resolve();
				await prompting.catch(() => {});
				await ending;
				await session.dispose();
				auth.close();
				gateway.restore();
				vi.restoreAllMocks();
			}
		},
		15_000,
	);
});

/** Holds `session`'s dispose at its drain, after its abort point, until the returned release runs. */
function holdDisposeDrain(session: AgentSession): { draining: Promise<void>; release: () => void } {
	const draining = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const waitForIdle = session.agent.waitForIdle.bind(session.agent);
	vi.spyOn(session.agent, "waitForIdle").mockImplementation(async () => {
		if (session.isDisposed) {
			draining.resolve();
			await released.promise;
		}
		return waitForIdle();
	});
	return { draining: draining.promise, release: () => released.resolve() };
}

describe("AgentSession.dispose while a step of a prompt's compaction is held", () => {
	// The hold is an await inside the prompt's pre-prompt compaction, before the summary it would start next, whose
	// requests go to the gateway.
	const cases = [
		{ path: "recovery", hold: "the failed turn's rollback", methods: ["soft"] },
		{ path: "recovery", hold: "a shake that falls back", methods: ["shake", "soft"] },
		{ path: "threshold", hold: "a shake that falls back", methods: ["shake", "soft"] },
	] as const;
	it.each(cases.flatMap(each => [false, true].map(dispose => ({ ...each, dispose }))))(
		"starts $path compaction after $hold only for a setup still current (dispose: $dispose)",
		async ({ path, hold, methods, dispose }) => {
			using dir = TempDir.createSync("dispose-held-compaction-");
			const auth = await AuthStorage.create(":memory:");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml(200_000));
			const registry = new ModelRegistry(auth, dir.join("models.yml"));
			const model = registry.find("anthropic", "claude-opus-5-5")!;
			const gateway = mockGatewayFetch(turn => answer(turn));
			const manager = SessionManager.inMemory();
			const seed: Message[] = [];
			// Threshold: the history is over the threshold. Recovery: the last turn failed on a context overflow.
			const repeat = path === "threshold" ? 1000 : 400;
			for (let n = 0; n < 5; n++) {
				seed.push({ role: "user", content: "an earlier question ".repeat(repeat), timestamp: n * 2 + 1 });
				const [input, output] = path === "threshold" ? [35_000, 3_500] : [20_000, 1_500];
				seed.push(assistant(model, "an earlier answer ".repeat(repeat), input, output));
			}
			if (path === "recovery") {
				seed.push({ role: "user", content: "request before the terminal error", timestamp: 11 });
				seed.push({
					...assistant(model, "", 220_000, 0),
					stopReason: "error",
					errorRequiresCompaction: true,
					errorMessage: "Context window exceeded",
				});
			}
			for (const row of seed) manager.appendMessage(row);
			const holding = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const holdHere = async () => {
				holding.resolve();
				await released.promise;
			};
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("auto_compaction_end", async event => {
						const fellBack =
							event.action === "shake" && !event.aborted && event.errorMessage?.includes("next preferred");
						if (hold === "a shake that falls back" && fellBack) await holdHere();
					});
				},
				dir.path(),
				new EventBus(),
				runtime,
				"hold-shake-fallback",
			);
			const mock = createMockModel({ responses: [{ content: ["answer"] }] });
			const session = new AgentSession({
				agent: new Agent({
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: seed },
					streamFn: mock.stream,
				}),
				sessionManager: manager,
				modelRegistry: registry,
				extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), manager, registry),
				settings: Settings.isolated({
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.methodOrder": [...methods],
					"compaction.keepRecentTokens": 1,
					"retry.enabled": false,
					"contextPromotion.enabled": false,
					...(path === "threshold" && { "compaction.idleEnabled": false, "compaction.thresholdTokens": 8000 }),
				}),
			});
			if (hold === "the failed turn's rollback") {
				const rollback = TurnRecovery.prototype.runRecoveryCompactionWithRollback;
				vi.spyOn(TurnRecovery.prototype, "runRecoveryCompactionWithRollback").mockImplementation(async function (
					this: TurnRecovery,
					...args
				) {
					await holdHere();
					return rollback.apply(this, args);
				});
			}
			const drain = holdDisposeDrain(session);
			const summarize = compaction.compact;
			let summaries = 0;
			vi.spyOn(compaction, "compact").mockImplementation((...args) => {
				summaries++;
				return summarize(...args);
			});
			const prompting = session.prompt("continue from the saved history");
			let ending: Promise<void> | undefined;
			try {
				await withTimeout(holding.promise, 5000, `the prompt never reached ${hold}`);
				if (dispose) {
					ending = session.dispose();
					await withTimeout(drain.draining, 5000, "the dispose never reached its drain");
				}
				const requestsBefore = gateway.requests.length;
				released.resolve();
				await prompting;
				expect({
					turns: mock.calls.length,
					summaries,
					requested: gateway.requests.length > requestsBefore,
				}).toEqual({ turns: dispose ? 0 : 1, summaries: dispose ? 0 : 1, requested: !dispose });
			} finally {
				released.resolve();
				drain.release();
				await prompting.catch(() => {});
				await ending;
				await session.dispose();
				auth.close();
				gateway.restore();
				vi.restoreAllMocks();
			}
		},
		15_000,
	);
});

describe("AgentSession.dispose while a promotion that will succeed waits for its target's credentials", () => {
	// The history is over the threshold and a larger-context local model is the promotion target; switching to it
	// fetches its metadata from the local server.
	it.each([
		{ dispose: false, metadataRequests: 1, model: "larger-context" },
		{ dispose: true, metadataRequests: 0, model: "claude-opus-5-5" },
	])(
		"switches the model only for a setup still current (dispose: $dispose)",
		async expected => {
			using dir = TempDir.createSync("dispose-held-promotion-switch-");
			const auth = await AuthStorage.create(":memory:");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml(40_000));
			let metadataRequests = 0;
			let counting = false;
			const registry = new ModelRegistry(auth, dir.join("models.yml"), {
				fetch: async input => {
					const url = String(input);
					if (url.includes(":1234/api/v0/models")) {
						if (counting) metadataRequests++;
						const window = { max_context_length: 400_000, loaded_context_length: 400_000 };
						return Response.json({ data: [{ id: "larger-context", type: "llm", state: "loaded", ...window }] });
					}
					if (url.includes(":1234/v1/models")) return Response.json({ data: [{ id: "larger-context" }] });
					return new Response(null, { status: 404 });
				},
			});
			await registry.refresh();
			const model = {
				...registry.find("anthropic", "claude-opus-5-5")!,
				contextPromotionTarget: "lm-studio/larger-context",
			};
			const target = registry.find("lm-studio", "larger-context")!;
			vi.spyOn(registry, "getAvailable").mockReturnValue([model, target]);
			const lookingUp = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const getApiKey = registry.getApiKey.bind(registry);
			vi.spyOn(registry, "getApiKey").mockImplementation(async (candidate, ...rest) => {
				if (candidate.id !== target.id) return getApiKey(candidate, ...rest);
				lookingUp.resolve();
				await releaseLookup.promise;
				return "local-key";
			});
			const manager = SessionManager.inMemory();
			const seed: Message[] = [];
			for (let n = 0; n < 5; n++) {
				seed.push({ role: "user", content: "an earlier question ".repeat(1000), timestamp: n * 2 + 1 });
				seed.push(assistant(model, "an earlier answer ".repeat(1000), 35_000, 3_500));
			}
			for (const row of seed) manager.appendMessage(row);
			const mock = createMockModel({ responses: [{ content: ["answer"] }] });
			const session = new AgentSession({
				agent: new Agent({
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: seed },
					streamFn: mock.stream,
				}),
				sessionManager: manager,
				modelRegistry: registry,
				settings: Settings.isolated({
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.idleEnabled": false,
					"compaction.methodOrder": ["soft"],
					"compaction.thresholdPercent": 20,
					"compaction.keepRecentTokens": 1,
					"retry.enabled": false,
					"contextPromotion.enabled": true,
				}),
			});
			const drain = holdDisposeDrain(session);
			counting = true;
			const prompting = session.prompt("continue from the saved history");
			let ending: Promise<void> | undefined;
			try {
				await withTimeout(lookingUp.promise, 5000, "the prompt never looked up the promotion target's key");
				if (expected.dispose) {
					ending = session.dispose();
					await withTimeout(drain.draining, 5000, "the dispose never reached its drain");
				}
				releaseLookup.resolve();
				await prompting;
				expect({ metadataRequests, model: session.model?.id }).toEqual({
					metadataRequests: expected.metadataRequests,
					model: expected.model,
				});
			} finally {
				releaseLookup.resolve();
				drain.release();
				await prompting.catch(() => {});
				await ending;
				await session.dispose();
				auth.close();
				vi.restoreAllMocks();
			}
		},
		30_000,
	);
});
