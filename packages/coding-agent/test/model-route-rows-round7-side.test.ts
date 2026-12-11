/**
 * Round 7 triage rows for side requests:
 * findings 10, 11, 12, 13, 16 and earlier finding 17.
 */
import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Context, Effort, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai/auth-retry";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveDialect } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { startCompletionProbe } from "@oh-my-pi/pi-coding-agent/task/completion-probe";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { withTimeout } from "@oh-my-pi/pi-utils";
import {
	expectCooldownStop,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	routeOf,
	routesOf,
	SOL_ROUTE,
	seedTurns,
	settle,
	stopOfError,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const MINI_ROUTE = "openai/gpt-4o-mini";
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const DEEPSEEK_ROUTE = "openrouter/deepseek/deepseek-v4-pro";
const GLM_ROUTE = "openrouter/z-ai/glm-4.7";
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
const VISION_API = "r7-side-vision-api";
const VISION_SOURCE = "test/r7-side-vision";
const VISION_PROVIDER = "r7vision";
const EYE_ROUTE = `${VISION_PROVIDER}/eye`;
const TEXT_ROUTE = `${VISION_PROVIDER}/text`;
const GEMINI_TEXT_ROUTE = `${VISION_PROVIDER}/gemini-2.5-flash`;
const SUMMARY_API = "r7-side-summary-api";
const SUMMARY_SOURCE = "test/r7-side-summary";
const SUMMARY_PROVIDER = "r7summary";
const SUMMARY_A_ROUTE = `${SUMMARY_PROVIDER}/a`;
const SUMMARY_B_ROUTE = `${SUMMARY_PROVIDER}/b`;

/**
 * Sonnet names gpt-4o-mini as its compaction model (`compactionModel`): the first summary model of a session on
 * Sonnet, which is the next. GLM sends no native tools (`supportsTools: false`), so the SDK's dialect (`tools.format:
 * auto`) gives it an owned tool dialect.
 */
const rows = useRouteRows({
	name: "model-route-rows-round7-side",
	extraYml: `  anthropic:
    modelOverrides:
      claude-sonnet-4-5:
        compactionModel: ${MINI_ROUTE}
  openrouter:
    modelOverrides:
      z-ai/glm-4.7:
        supportsTools: false
`,
});

const NOTE: AgentTool = {
	name: "note",
	label: "Note",
	description: "Records a note",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "noted" }] }),
};

const callTool = (name: string, usage?: MockResponse["usage"]): MockResponse => ({
	content: [{ type: "toolCall", name, arguments: {} }],
	...(usage ? { usage } : {}),
});

function blockingTool(name: string): {
	tool: AgentTool;
	started: Promise<void>;
	release: () => void;
} {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	rows.onCleanup(() => gate.resolve());
	return {
		tool: {
			name,
			label: name,
			description: `Blocking ${name} tool`,
			parameters: type({}),
			execute: async () => {
				started.resolve();
				await gate.promise;
				return { content: [{ type: "text", text: "done" }] };
			},
		},
		started: started.promise,
		release: () => gate.resolve(),
	};
}

function dialectSession(model: Model, next: Model, seed?: (manager: SessionManager) => void) {
	const requests: RouteRequest[] = [];
	const calls: string[] = [];
	const sink = { requests, calls, run: () => 0 };
	const sessionManager = SessionManager.inMemory();
	seed?.(sessionManager);
	const agent = new Agent({
		getApiKey: requestModel => `${requestModel.provider}-test-key`,
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools: [NOTE],
			messages: sessionManager.buildSessionContext().messages,
		},
		convertToLlm,
		streamFn: rows.recorder(() => OK, "agent", sink),
		dialectResolver: dialectModel => resolveDialect("auto", dialectModel),
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.modelFallback": true,
		"retry.fallbackChains": { [routeOf(model)]: [routeOf(next)] },
	});
	settings.setModelRole("default", routeOf(model));
	const live = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: rows.registry,
		sideStreamFn: rows.recorder(() => OK, "side", sink),
	});
	rows.track(live);
	return { live, requests };
}

function seedToolExchange(manager: SessionManager, model: Model): void {
	const now = Date.now();
	manager.appendMessage({ role: "user", content: "Record a note.", timestamp: now });
	const toolCallReply: AssistantMessage = {
		role: "assistant",
		content: [{ type: "toolCall", id: "call-note-1", name: NOTE.name, arguments: {} }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "toolUse",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: now + 1,
	};
	manager.appendMessage(toolCallReply);
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-note-1",
		toolName: NOTE.name,
		content: [{ type: "text", text: "noted" }],
		isError: false,
		timestamp: now + 2,
	});
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Done." }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 150,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 160,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: now + 3,
	});
}

function contextHasNativeToolHistory(context: Context): boolean {
	return context.messages.some(
		message =>
			message.role === "toolResult" ||
			(message.role === "assistant" &&
				Array.isArray(message.content) &&
				message.content.some(block => block.type === "toolCall")),
	);
}

function contextHasImageBlock(context: Context): boolean {
	return context.messages.some(
		message =>
			(message.role === "user" || message.role === "toolResult") &&
			Array.isArray(message.content) &&
			message.content.some(block => block.type === "image"),
	);
}

describe("model-route rows: review round 7, side requests", () => {
	it("round 7, finding 10 (reject a superseded side choice before sending): selecting Mini while /btw awaits Sol's key during a run serving Opus sends no side request to Sol", async () => {
		// Sol is already cooling when the run starts, so Opus serves the run directly without adding Sol to
		// per-turn held routes; Sol's cooldown then ends while Opus is still serving the in-flight run.
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
		const step = blockingTool("step");
		let onOpus = false;
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			tools: [step.tool],
			answer: (model, attempt) => {
				if (routeOf(model) === SOL_ROUTE && !onOpus) return OVERLOADED;
				if (routeOf(model) === OPUS_ROUTE && attempt === 1) {
					onOpus = true;
					return callTool("step");
				}
				return OK;
			},
		});

		const mainPrompt = live.prompt("Take one step");
		await withTimeout(step.started, 5_000, "The run on Opus did not reach its tool call");
		expect(live.model && routeOf(live.model)).toBe(OPUS_ROUTE);

		// Sol's cooldown ends while Opus is still serving the in-flight run.
		rows.registry.clearSuppressedSelectors();
		// Hold Sol's key lookup so the user can choose Mini before the side chooser resolves.
		const pendingSolKey = Promise.withResolvers<string | undefined>();
		rows.onCleanup(() => pendingSolKey.resolve(undefined));
		const solKeyRead = Promise.withResolvers<void>();
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) => {
			if (routeOf(model) === SOL_ROUTE) {
				solKeyRead.resolve();
				return pendingSolKey.promise;
			}
			return getApiKey(model, ...rest);
		});

		const sidePromise = settle(live.runEphemeralTurn({ promptText: "An aside while streaming" }));
		const race = await Promise.race([
			solKeyRead.promise.then(() => "key_read" as const),
			sidePromise.then(() => "side_done" as const),
		]);
		if (race === "key_read") {
			// User selects Mini before Sol's key lookup finishes; serving stays Opus because main is in flight.
			await live.setModel(rows.model("openai", "gpt-4o-mini"));
			pendingSolKey.resolve("openai-test-key");
			await sidePromise;
		}
		step.release();
		await mainPrompt;
		await live.waitForIdle();

		const sideRoutes = routesOf(requests.filter(request => request.by === "side"));
		expect(sideRoutes).not.toContain(SOL_ROUTE);
	});

	it("round 7, finding 11 (honor a no-route decision on a side request): with Sol at its fail-closed usage reserve and serving Opus keyless, handoff sends nothing to Sol", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			settings: {
				"compaction.keepRecentTokens": 1,
				"retry.usageAwareFallback": true,
				"retry.usageReservePolicy": "fail-closed",
			},
			seed: manager => seedTurns(manager, rows.sol, 2),
			answer: (model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? OVERLOADED : OK),
		});

		// Sol fails once so Opus serves the turn; then clear Sol's cooldown and drop Opus's credential.
		await turn(live, "Fail over to Opus");
		expect(live.model && routeOf(live.model)).toBe(OPUS_ROUTE);
		rows.registry.clearSuppressedSelectors();
		rows.authStorage.keys.removeRuntime("anthropic");
		requests.length = 0;

		// Sol is at its usage reserve under fail-closed (excluded by admits), while Opus has no key.
		vi.spyOn(rows.authStorage.health, "model").mockImplementation(async provider =>
			provider === "openai"
				? { state: "reserve", accounts: [{ credentialId: 1, credentialType: "oauth", state: "reserve" }] }
				: { state: "healthy", accounts: [] },
		);

		const handedOff = await settle(live.compact(undefined, { mode: "handoff" }));
		const sideRoutes = routesOf(requests.filter(request => request.by === "side"));
		expect(sideRoutes).toEqual([]);
		expect(handedOff.error).toBeDefined();
	});

	/** A session on Sonnet with two turns behind it, whose first summary model is gpt-4o-mini. */
	function summarySession(
		settings: Record<string, unknown>,
		answer: (model: Model, attempt: number, context: Context) => MockResponse,
		options?: { roles?: Record<string, string>; extra?: Partial<ConstructorParameters<typeof AgentSession>[0]> },
	) {
		const sonnet = rows.model("anthropic", "claude-sonnet-4-5");
		expect(sonnet.compactionModel).toBe(MINI_ROUTE);
		return rows.session({
			model: sonnet,
			settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1, ...settings },
			roles: options?.roles,
			extra: options?.extra,
			seed: manager => seedTurns(manager, sonnet, 2),
			answer,
		});
	}

	// Fixed at the member's round 7 by the fix of verdict finding S5 (the effort cap no longer exempts a requested
	// candidate, `src/session/model-router.ts`): both rows pass at sami 54e755b0 and fail at ba438879.
	it("round 7, finding 12 (exclude over-cap summary routes before comparing deadlines): with a low effort cap, manual compaction ignores a cooling over-cap role model and reports the eligible summary model's deadline", async () => {
		expect(modelSupportsEffortCeiling(rows.model("openrouter", "deepseek/deepseek-v4-pro"), Effort.Low)).toBe(false);
		expect(modelSupportsEffortCeiling(rows.model("openai", "gpt-4o-mini"), Effort.Low)).toBe(true);
		const { live, calls } = summarySession({}, () => OK, {
			roles: { slow: DEEPSEEK_ROUTE },
			extra: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
		});

		const now = Date.now();
		const deepseekEnds = now + HOUR_MS; // T1 < T2, over the low effort cap
		const miniEnds = now + 2 * HOUR_MS; // T2, eligible under low effort cap
		const laterEnds = now + 5 * HOUR_MS;
		rows.registry.suppressSelector(DEEPSEEK_ROUTE, deepseekEnds, "usage: one hour");
		rows.registry.suppressSelector(MINI_ROUTE, miniEnds, "usage: two hours");
		for (const model of rows.registry.getAvailable()) {
			const route = routeOf(model);
			if (route !== DEEPSEEK_ROUTE && route !== MINI_ROUTE) {
				rows.registry.suppressSelector(route, laterEnds, "usage: five hours");
			}
		}

		const compacted = await settle(live.compact());

		expect(calls).toEqual([]);
		expectCooldownStop(stopOfError(compacted.error), MINI_ROUTE, miniEnds);
	});

	it("round 7, finding 12 (exclude over-cap summary routes before comparing deadlines): without cooldowns, a low-capped manual compaction does not send a summary request to an over-cap role model", async () => {
		expect(modelSupportsEffortCeiling(rows.model("openrouter", "deepseek/deepseek-v4-pro"), Effort.Low)).toBe(false);
		const { live, requests } = summarySession({}, () => OK, {
			roles: { smol: DEEPSEEK_ROUTE },
			extra: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
		});
		const deepseek = rows.model("openrouter", "deepseek/deepseek-v4-pro");
		const mini = rows.model("openai", "gpt-4o-mini");
		const sonnet = rows.model("anthropic", "claude-sonnet-4-5");
		// Restrict available summary models to [mini, sonnet, deepseek] and make mini and sonnet keyless so only
		// over-cap deepseek has a key.
		vi.spyOn(rows.registry, "getAvailable").mockReturnValue([mini, sonnet, deepseek]);
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) => {
			const route = routeOf(model);
			if (route === MINI_ROUTE || route === SONNET_ROUTE) return Promise.resolve(undefined);
			return getApiKey(model, ...rest);
		});

		await settle(live.compact());

		const summaryRoutes = routesOf(requests.filter(request => request.by === "side"));
		expect(summaryRoutes).not.toContain(DEEPSEEK_ROUTE);
	});

	it.each([
		["cooling for an hour", "cooling"],
		["keyless", "keyless"],
	] as const)(
		"round 7, finding 13 (do not count an unavailable summary model as another usable route): with the first summary model %s, automatic compaction retries the second after a 40 s Retry-After within the 60 s bound",
		async (_label, mode) => {
			const waits: number[] = [];
			vi.spyOn(scheduler, "wait").mockImplementation(async (delay?: number) => {
				if (typeof delay === "number") waits.push(delay);
			});
			// U retries the last split summary independently, through the oneshot's own timer.
			// Observe the same 40 s wait without replacing unrelated request, cancellation or watchdog timers.
			const realSetTimeout = globalThis.setTimeout;
			vi.spyOn(globalThis, "setTimeout").mockImplementation(((
				fn: (...args: unknown[]) => unknown,
				delay?: number,
				...args: unknown[]
			) => {
				if (delay === 40_000) {
					waits.push(delay);
					return realSetTimeout(fn as () => void, 0, ...args);
				}
				return realSetTimeout(fn as () => void, delay, ...args);
			}) as unknown as typeof setTimeout);
			const summaryRoutes: string[] = [];
			const mockA = createMockModel({
				provider: SUMMARY_PROVIDER,
				id: "a",
				handler: () => {
					summaryRoutes.push(SUMMARY_A_ROUTE);
					return OK;
				},
			});
			const mockB = createMockModel({
				provider: SUMMARY_PROVIDER,
				id: "b",
				handler: () => {
					summaryRoutes.push(SUMMARY_B_ROUTE);
					if (!waits.some(delay => delay >= 40_000)) {
						return {
							stopReason: "error",
							errorMessage: "429 rate_limit_error retry-after-ms=40000",
						};
					}
					return OK;
				},
			});
			rows.registry.registerProvider(
				SUMMARY_PROVIDER,
				{
					baseUrl: "https://r7-summary.example.test/v1",
					apiKey: NO_AUTH_SENTINEL,
					api: SUMMARY_API,
					streamSimple: (model, context, options) =>
						streamSimple(model.id === "a" ? mockA : mockB, context, options),
					models: [
						{
							id: "a",
							name: "Summary A",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 4_096,
						},
						{
							id: "b",
							name: "Summary B",
							compactionModel: SUMMARY_A_ROUTE,
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 4_096,
						},
					],
				},
				SUMMARY_SOURCE,
			);
			rows.authStorage.keys.setRuntime(SUMMARY_PROVIDER, `${SUMMARY_PROVIDER}-test-key`);
			rows.onCleanup(() => {
				rows.authStorage.keys.removeRuntime(SUMMARY_PROVIDER);
				rows.registry.unregisterProvider(SUMMARY_PROVIDER);
				unregisterCustomApis(SUMMARY_SOURCE);
			});

			const modelA = rows.model(SUMMARY_PROVIDER, "a");
			const modelB = rows.model(SUMMARY_PROVIDER, "b");
			expect(modelB.compactionModel).toBe(SUMMARY_A_ROUTE);
			vi.spyOn(rows.registry, "getAvailable").mockReturnValue([modelA, modelB]);
			if (mode === "cooling") {
				rows.registry.suppressSelector(SUMMARY_A_ROUTE, Date.now() + HOUR_MS, "usage: one hour");
			} else {
				const getApiKey = rows.registry.getApiKey.bind(rows.registry);
				vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) =>
					routeOf(model) === SUMMARY_A_ROUTE ? Promise.resolve(undefined) : getApiKey(model, ...rest),
				);
			}

			const { live } = rows.session({
				model: modelB,
				settings: {
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.autoContinue": false,
					"compaction.thresholdTokens": 2_000,
					"contextPromotion.enabled": false,
					"retry.enabled": true,
					"retry.maxRetries": 2,
					"retry.maxDelayMs": 60_000,
				},
				seed: manager => seedTurns(manager, modelB, 2),
				answer: () => ({ content: ["ok"], usage: { input: 5_000 } }),
				extra: { sideStreamFn: streamSimple },
			});

			const ended = Promise.withResolvers<{ result: unknown; errorMessage?: string }>();
			live.subscribe(event => {
				if (event.type === "auto_compaction_end") {
					ended.resolve({ result: event.result, errorMessage: event.errorMessage });
				}
			});
			await turn(live, "A turn past the threshold");
			const outcome = await withTimeout(ended.promise, 10_000, "No automatic compaction ended");

			expect({
				onlyB: summaryRoutes.length > 0 && summaryRoutes.every(route => route === SUMMARY_B_ROUTE),
				waited40s: waits.some(delay => delay >= 40_000),
				compacted: outcome.result !== undefined,
				errorMessage: outcome.errorMessage,
			}).toEqual({
				onlyB: true,
				waited40s: true,
				compacted: true,
				errorMessage: undefined,
			});
		},
	);

	it("round 7, finding 16 (apply the cache-spend check to the route receiving the probe): after Sol recovers while Opus holds the warm cache, the completion probe sends no request to uncached Sol", async () => {
		// Sol is cooling when the run starts, so Opus serves the run directly without adding Sol to held routes.
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
		const step = blockingTool("step");
		let onOpus = false;
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			tools: [step.tool],
			answer: (model, attempt) => {
				const route = routeOf(model);
				if (route === SOL_ROUTE && !onOpus) return OVERLOADED;
				if (route === OPUS_ROUTE && attempt === 1) {
					onOpus = true;
					return callTool("step", {
						input: 10,
						output: 2,
						cacheRead: 100_000,
						cacheWrite: 0,
						totalTokens: 100_012,
						cttl: { ephemeral5m: 100_000 },
					});
				}
				return { content: ['{"pct": 40, "stage": "running"}'] };
			},
		});
		// The SDK's stream wrapper records the sent prefix; a bare Agent fixture must do that too.
		const stream = live.agent.streamFn!;
		live.agent.streamFn = (model, context, options) => {
			live.startCacheWarming(model, context, options ?? {});
			live.markPromptCacheDispatched(context);
			return stream(model, context, options);
		};

		// Main run serves on Opus and pauses inside a tool call with a warm prompt cache on Opus.
		const mainPrompt = live.prompt("Work on Opus");
		await withTimeout(step.started, 5_000, "The run on Opus did not reach its tool call");
		expect(live.model && routeOf(live.model)).toBe(OPUS_ROUTE);
		expect(live.promptCacheExpiresAt()).toBeGreaterThan(Date.now() + 60_000);

		// Sol recovers while Opus is still running with its warm cache.
		rows.registry.clearSuppressedSelectors();
		// Trigger the first completion probe tick synchronously through startCompletionProbe.
		const probeController = new AbortController();
		rows.onCleanup(() => probeController.abort());
		let fireFirstTick: (() => Promise<void>) | undefined;
		const realSetTimeout = globalThis.setTimeout;
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			fn: (...args: unknown[]) => unknown,
			delay?: number,
			...args: unknown[]
		) => {
			if (!fireFirstTick && delay === 2 * 60_000) {
				fireFirstTick = async () => {
					await fn(...args);
				};
				return { unref: () => {} } as unknown as NodeJS.Timeout;
			}
			return realSetTimeout(fn as () => void, delay, ...args);
		}) as unknown as typeof setTimeout);
		startCompletionProbe({
			session: () => live,
			signal: probeController.signal,
			onEstimate: () => {},
		});
		setTimeoutSpy.mockRestore();
		if (!fireFirstTick) throw new Error("Completion probe did not schedule its first 2-minute tick");

		await fireFirstTick();
		probeController.abort();
		step.release();
		await mainPrompt;
		await live.waitForIdle();

		const probeRoutes = routesOf(requests.filter(request => request.by === "side"));
		// Either the probe is skipped or it goes to cached Opus; it must never pay uncached price on Sol.
		expect(probeRoutes).not.toContain(SOL_ROUTE);
	});

	it("round 7, earlier finding 17 (side-request content: image conversion): a vision side route from a text-only serving route receives the image block, not a text-only placeholder", async () => {
		const sideRequests: Array<{ route: string; context: Context }> = [];
		const mockEye = createMockModel({
			provider: VISION_PROVIDER,
			id: "eye",
			handler: context => {
				sideRequests.push({ route: EYE_ROUTE, context });
				return OK;
			},
		});
		const mockText = createMockModel({
			provider: VISION_PROVIDER,
			id: "text",
			handler: context => {
				sideRequests.push({ route: TEXT_ROUTE, context });
				return OK;
			},
		});
		registerCustomApi(
			VISION_API,
			(model, context, options) => streamSimple(model.id === "eye" ? mockEye : mockText, context, options),
			VISION_SOURCE,
		);
		rows.registry.registerProvider(VISION_PROVIDER, {
			baseUrl: "https://r7-vision.example.test/v1",
			apiKey: NO_AUTH_SENTINEL,
			api: VISION_API,
			models: [
				{
					id: "eye",
					name: "Eye Vision",
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 4_096,
				},
				{
					id: "text",
					name: "Text Only",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 4_096,
				},
			],
		});
		rows.authStorage.keys.setRuntime(VISION_PROVIDER, `${VISION_PROVIDER}-test-key`);
		rows.onCleanup(() => {
			rows.authStorage.keys.removeRuntime(VISION_PROVIDER);
			rows.registry.unregisterProvider(VISION_PROVIDER);
			unregisterCustomApis(VISION_SOURCE);
		});

		const eye = rows.model(VISION_PROVIDER, "eye");
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "Inspect this screenshot." },
				// A decodable 1x1 PNG: the pipeline replaces undecodable bytes with text before any route reads them.
				{
					type: "image",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
					mimeType: "image/png",
				},
			],
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Looking at it." }],
			api: eye.api,
			provider: eye.provider,
			model: eye.id,
			stopReason: "stop",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() + 1,
		});

		const { live } = await rows.start(
			{ model: eye, sessionManager },
			{
				"retry.maxRetries": 0,
				"retry.modelFallback": true,
				"retry.fallbackChains": { [EYE_ROUTE]: [TEXT_ROUTE] },
			},
			(model, attempt) => (routeOf(model) === EYE_ROUTE && attempt === 1 ? OVERLOADED : OK),
		);

		// First turn fails on vision `eye` and serves on text-only `text`.
		await turn(live, "Continue");
		expect(live.model && routeOf(live.model)).toBe(TEXT_ROUTE);

		// Vision `eye` recovers; run a side turn while the session is still idle on text-only `text`.
		rows.registry.clearSuppressedSelectors();
		sideRequests.length = 0;

		await live.runEphemeralTurn({ promptText: "Describe the screenshot" });

		// Every side request must match its destination model's image capability: `eye` must receive the image block.
		const observed = sideRequests.map(request => ({
			route: request.route,
			hasImage: contextHasImageBlock(request.context),
			expectedImage: request.route === EYE_ROUTE,
		}));
		expect(observed.length).toBeGreaterThan(0);
		expect(observed.every(entry => entry.hasImage === entry.expectedImage)).toBe(true);
	});
	it("round 7, earlier finding 17 (side-request content: description pruning): a non-Gemini side route from a Gemini serving route keeps tool descriptions instead of inheriting Gemini's pruning flag", async () => {
		const sideRequests: Array<{ route: string; context: Context }> = [];
		const mockEye = createMockModel({
			provider: VISION_PROVIDER,
			id: "eye",
			handler: context => {
				sideRequests.push({ route: EYE_ROUTE, context });
				return OK;
			},
		});
		const mockGemini = createMockModel({
			provider: VISION_PROVIDER,
			id: "gemini-2.5-flash",
			handler: context => {
				sideRequests.push({ route: GEMINI_TEXT_ROUTE, context });
				return OK;
			},
		});
		registerCustomApi(
			VISION_API,
			(model, context, options) => streamSimple(model.id === "eye" ? mockEye : mockGemini, context, options),
			VISION_SOURCE,
		);
		rows.registry.registerProvider(VISION_PROVIDER, {
			baseUrl: "https://r7-vision.example.test/v1",
			apiKey: NO_AUTH_SENTINEL,
			api: VISION_API,
			models: [
				{
					id: "eye",
					name: "Eye Non-Gemini",
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 4_096,
				},
				{
					id: "gemini-2.5-flash",
					name: "Gemini Serving",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 4_096,
				},
			],
		});
		rows.authStorage.keys.setRuntime(VISION_PROVIDER, `${VISION_PROVIDER}-test-key`);
		rows.onCleanup(() => {
			rows.authStorage.keys.removeRuntime(VISION_PROVIDER);
			rows.registry.unregisterProvider(VISION_PROVIDER);
			unregisterCustomApis(VISION_SOURCE);
		});

		const eye = rows.model(VISION_PROVIDER, "eye");
		const { live } = await rows.start(
			{ model: eye },
			{
				"retry.maxRetries": 0,
				"retry.modelFallback": true,
				"retry.fallbackChains": { [EYE_ROUTE]: [GEMINI_TEXT_ROUTE] },
			},
			(model, attempt) => (routeOf(model) === EYE_ROUTE && attempt === 1 ? OVERLOADED : OK),
		);

		// First turn fails on `eye` and serves on Gemini, which sets `pruneToolDescriptions = true`.
		await turn(live, "Continue");
		expect(live.model && routeOf(live.model)).toBe(GEMINI_TEXT_ROUTE);
		expect(live.agent.pruneToolDescriptions).toBe(true);

		// `eye` recovers; run a side turn while the session is still idle on Gemini.
		rows.registry.clearSuppressedSelectors();
		sideRequests.length = 0;

		await live.runEphemeralTurn({ promptText: "An aside" });

		// A side request to non-Gemini `eye` must carry non-empty tool descriptions; a request to Gemini prunes them.
		const observed = sideRequests.map(request => ({
			route: request.route,
			hasTools: (request.context.tools ?? []).length > 0,
			descriptionsNonEmpty: (request.context.tools ?? []).every(tool => (tool.description ?? "").length > 0),
			expectedNonEmpty: request.route === EYE_ROUTE,
		}));
		expect(observed.length).toBeGreaterThan(0);
		expect(observed.every(entry => entry.hasTools && entry.descriptionsNonEmpty === entry.expectedNonEmpty)).toBe(
			true,
		);
	});

	it("round 7, earlier finding 17 (side-request content: owned-dialect history): a side turn routed to an owned-dialect model (GLM) does not send native tool-call history", async () => {
		const glm = rows.model("openrouter", "z-ai/glm-4.7");
		expect(resolveDialect("auto", glm)).toBeDefined();
		expect(resolveDialect("auto", rows.sol)).toBeUndefined();
		const { live, requests } = dialectSession(rows.sol, glm, manager => seedToolExchange(manager, rows.sol));
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS, "usage: an hour");

		await live.runEphemeralTurn({ promptText: "Summarize the note" });

		const side = requests.filter(request => request.by === "side");
		expect(side.length).toBe(1);
		// Every request sent to owned-dialect GLM must carry no native toolCall/toolResult blocks.
		const sentNativeToGlm = side.filter(
			request => request.route === GLM_ROUTE && contextHasNativeToolHistory(request.context),
		);
		expect(sentNativeToGlm).toEqual([]);
	});

	it("round 7, earlier finding 17 (side-request content: owned-dialect history, same-model control): a side turn on an owned-dialect session (GLM) does not send native tool-call history", async () => {
		const glm = rows.model("openrouter", "z-ai/glm-4.7");
		expect(resolveDialect("auto", glm)).toBeDefined();
		const { live, requests } = dialectSession(glm, rows.sol, manager => seedToolExchange(manager, glm));

		await live.runEphemeralTurn({ promptText: "Summarize the note" });

		const side = requests.filter(request => request.by === "side");
		expect(side.length).toBe(1);
		expect(side[0]!.route).toBe(GLM_ROUTE);
		expect(contextHasNativeToolHistory(side[0]!.context)).toBe(false);
	});
});
