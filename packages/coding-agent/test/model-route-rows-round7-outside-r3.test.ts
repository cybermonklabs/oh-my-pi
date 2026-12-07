/**
 * The rows of LINUX-2309's `c-member-tests` for the seventh review of the member (e23d9142) whose cases are outside
 * R3 by LINUX-2309's spec (dispatch://LINUX-2309/spec, "Cases left outside R3"):
 * - finding 3 (from the boundary rows): an OpenRouter `only` upstream allowlist, which LINUX's files never name;
 * - finding 12 (from the side rows): a compaction summary under an effort ceiling, which LINUX never sets;
 * - finding 14 (from the runs rows): the fallback receipt of a run during which another model was chosen, which only
 *   a person picking a model mid-run in a LINUX pane reaches.
 * They fail at e23d9142 and at ba438879, and a separate member fixes them later (LINUX-2296 R10). The rows of findings
 * 3 and 14 run as expected failures (`it.failing`): each passes while its assertion fails, and fails once the case is
 * fixed. Finding 12's rows pass at the round-7 head (the fix of verdict finding S5 removed their cause), so they run as
 * ordinary rows. Each source
 * file's rows keep their own describe and that file's catalog: `useRouteRows` registers its hooks inside the describe,
 * which scopes them to it.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Context, Effort, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { CyberPolicyClosure } from "@oh-my-pi/pi-coding-agent/session/cyber-policy-closure";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	clockAt,
	expectCooldownStop,
	HOUR_MS,
	lastAssistant,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RowSessionOptions,
	routeOf,
	routesOf,
	SOL_ROUTE,
	seedTurns,
	settle,
	stopOfError,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

// The boundary rows' helpers (`model-route-rows-round7-boundary.test.ts`).
/** The two upstreams an SDK caller allows for an OpenRouter model (`openRouterRouting.only`). */
const UPSTREAMS = ["cerebras", "z-ai"];

/** `model` restricted to the upstreams `only`, as an SDK caller sets an OpenRouter model's `openRouterRouting`. */
function restrictedTo(model: Model, only: string[]): Model {
	return { ...model, compat: { ...(model.compat ?? {}), openRouterRouting: { only } } } as Model;
}

/** The upstream allowlist an OpenRouter request of `model` carries (`openRouterRouting.only`), if any. */
function allowlistOf(model: Model | undefined): readonly string[] | undefined {
	const compat: unknown = model?.compat;
	if (!compat || typeof compat !== "object" || !("openRouterRouting" in compat)) return undefined;
	const routing: unknown = compat.openRouterRouting;
	return routing && typeof routing === "object" && "only" in routing && Array.isArray(routing.only)
		? routing.only
		: undefined;
}

/** The models `live`'s agent handed to its stream, in order: each is what the provider request is built from. */
function sentModels(live: AgentSession): Model[] {
	const sent: Model[] = [];
	const stream = live.agent.streamFn;
	live.agent.streamFn = (...args) => {
		sent.push(args[0]);
		return stream(...args);
	};
	return sent;
}

/** Resolves after a macrotask turn: every microtask chain queued before it (a session's waiters) has run. */
function drainMicrotasks(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

// The side rows' routes (`model-route-rows-round7-side.test.ts`).
const MINI_ROUTE = "openai/gpt-4o-mini";
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const DEEPSEEK_ROUTE = "openrouter/deepseek/deepseek-v4-pro";

// The runs rows' constants (`model-route-rows-round7-runs.test.ts`).
const SONNET_WINDOW = 4_000;
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

describe("c-member-tests rows outside R3: review round 7 of the member (e23d9142, f447384e), the run boundary", () => {
	const rows = useRouteRows({ name: "model-route-rows-round7-outside-r3-boundary" });

	/**
	 * Model discovery held until the returned function lands it: from then on the catalog's row of `refreshed`'s
	 * provider/id is `refreshed` (discovery's row, which carries no caller's upstream restriction), and the startup
	 * waiters (`awaitInitialBackgroundRefresh`) resume.
	 */
	function holdDiscovery(refreshed: Model): () => Promise<void> {
		const settled = Promise.withResolvers<void>();
		rows.onCleanup(() => settled.resolve());
		let landed = false;
		const find = rows.registry.find.bind(rows.registry);
		vi.spyOn(rows.registry, "awaitInitialBackgroundRefresh").mockImplementation(() => settled.promise);
		vi.spyOn(rows.registry, "find").mockImplementation((provider, id) =>
			landed && provider === refreshed.provider && id === refreshed.id ? refreshed : find(provider, id),
		);
		return async () => {
			landed = true;
			settled.resolve();
			// The session's discovery waiters resume on the resolution and run as microtasks.
			await drainMicrotasks();
		};
	}

	// Round 7, finding 3, outside R3: an OpenRouter `only` upstream allowlist, which LINUX's files never name.
	it.failing(
		"round 7, finding 3 (preserve upstream restrictions during metadata refresh): a session that requests GLM restricted to two upstreams while Opus serves for it keeps the restriction through discovery's window refresh, and its next request on GLM after the cooldown carries the allowlist",
		async () => {
			const glm = rows.model("openrouter", "z-ai/glm-4.7");
			const restricted = restrictedTo(glm, UPSTREAMS);
			const glmRoute = routeOf(restricted);
			// Discovery reports another context window for GLM's catalog row.
			const land = holdDiscovery({ ...glm, contextWindow: Math.floor((glm.contextWindow ?? 200_000) / 2) });
			const startedAt = Date.now();
			const { live, requests } = rows.session({
				model: restricted,
				chains: { [glmRoute]: [OPUS_ROUTE] },
				maxRetries: 0,
				extra: { rebindModelAfterDiscovery: true },
				answer: (model, attempt) => (routeOf(model) === glmRoute && attempt === 1 ? OVERLOADED : OK),
			});
			const sent = sentModels(live);

			await turn(live, "GLM fails over: Opus serves");
			const cooldownEnd = rows.coolingUntil(glmRoute) ?? startedAt + 5 * 60_000;
			await land();
			clockAt(cooldownEnd + 1_000);
			await turn(live, "After GLM's cooldown");

			expect({
				routes: routesOf(requests),
				sentToGlm: sent.filter(model => model.provider === "openrouter").map(allowlistOf),
			}).toEqual({
				routes: [glmRoute, OPUS_ROUTE, glmRoute],
				sentToGlm: [UPSTREAMS, UPSTREAMS],
			});
		},
	);
});

describe("c-member-tests rows outside R3: review round 7 triage (e23d9142), side requests", () => {
	/**
	 * The side rows' catalog. Sonnet names gpt-4o-mini as its compaction model (`compactionModel`): the first summary
	 * model of a session on Sonnet, which is the next. GLM sends no native tools (`supportsTools: false`), so the
	 * SDK's dialect (`tools.format: auto`) gives it an owned tool dialect.
	 */
	const rows = useRouteRows({
		name: "model-route-rows-round7-outside-r3-side",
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

	// Round 7, finding 12, outside R3: a compaction summary under an effort ceiling, which LINUX never sets. It passes at
	// the round-7 head: the fix of verdict finding S5 (the effort cap no longer exempts a requested candidate,
	// `src/session/model-router.ts`) removed the cause this finding names, so it runs as an ordinary row.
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

	// Round 7, finding 12, outside R3; fixed with verdict finding S5, as the row above.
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
});

describe("c-member-tests rows outside R3: review round 7 of the member (e23d9142), a choice made inside a run", () => {
	const rows = useRouteRows({
		name: "model-route-rows-round7-outside-r3-runs",
		// The runs rows' catalog: a small window for Sonnet 4.5, whose context promotion goes to Opus 5.5.
		extraYml: `  anthropic:
    modelOverrides:
      claude-sonnet-4-5:
        contextWindow: ${SONNET_WINDOW}
        contextPromotionTarget: ${OPUS_ROUTE}
`,
	});

	describe("round 7, finding 14 (bind the fallback receipt to the run that produced the answer)", () => {
		// Round 7, finding 14, outside R3: the fallback receipt of a run during which another model was chosen, which only a person picking a model mid-run in a LINUX pane reaches.
		it.failing(
			"a model a person selects while fallback Opus answers for overloaded Sol leaves that answer attributed to Opus as a fallback, and Opus's success is announced",
			async () => {
				let live: AgentSession | undefined = undefined;
				let selected = false;
				const answer = (async (model: Model) => {
					if (routeOf(model) === SOL_ROUTE) return OVERLOADED;
					if (routeOf(model) === OPUS_ROUTE && live && !selected) {
						// The person's choice (RPC `set_model`) lands while Opus's answer is in flight.
						selected = true;
						await withTimeout(live.setModel(rows.model("openai", "gpt-4o-mini")), 5_000, "The selection hung");
					}
					return OK;
				}) as RowSessionOptions["answer"];
				const session = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer });
				live = session.live;
				const succeeded: string[] = [];
				live.subscribe(event => {
					if (event.type === "retry_fallback_succeeded") succeeded.push(event.model);
				});

				await turn(live, "Sol is overloaded: Opus answers");

				const reply = lastAssistant(live);
				const serving = live.servingModel;
				expect({
					answeredBy: reply && `${reply.provider}/${reply.model}`,
					selectedWhileItAnswered: selected,
					receipt: { model: serving?.modelIdentity, isFallback: serving?.isFallback },
					succeeded: succeeded.filter(model => model.startsWith(OPUS_ROUTE)).length,
				}).toEqual({
					answeredBy: OPUS_ROUTE,
					selectedWhileItAnswered: true,
					receipt: { model: OPUS_ROUTE, isFallback: true },
					succeeded: 1,
				});
			},
		);

		// Round 7, finding 14, outside R3: the fallback receipt of a run during which another model was chosen, which only a person picking a model mid-run in a LINUX pane reaches.
		it.failing(
			"a task whose model A is overloaded is answered by its fallback B; a model C selected for the task while B answers leaves the task's receipt and published progress naming B as a fallback",
			async () => {
				const run = await runFallbackTask();

				expect({
					exitCode: run.exitCode,
					answeredBy: run.requests.at(-1),
					selected: run.selected,
					receipt: run.receipt,
					published: run.published,
				}).toEqual({
					exitCode: 0,
					answeredBy: "route-b",
					selected: true,
					receipt: { model: "mock/route-b", isFallback: true },
					published: { model: "mock/route-b", isFallback: true },
				});
			},
			30_000,
		);
	});
});

/** A task subagent's run: what it sent, whether C was selected while B answered, and its receipt. */
interface FallbackTaskRun {
	exitCode: number;
	error: string | undefined;
	/** The mock model ids that received a request, in order. */
	requests: string[];
	selected: boolean;
	/** The model the task's result names as the one that served it, and whether it reports it as a fallback. */
	receipt: { model: string | undefined; isFallback: boolean | undefined };
	/** The last progress update the task published (`onProgress`). */
	published: { model: string | undefined; isFallback: boolean | undefined };
}

/**
 * Runs a task subagent on `mock/route-a`, whose retry fallback chain is `mock/route-b` (`runSubprocess`, as the
 * task tool starts one; the setup of `runTaskSubagent` in the row helper). Route A answers every request with a
 * 503; B answers, and `mock/route-c` is selected for the task's session (as a person's choice through the session
 * publisher, `setModelTemporary`) while B's first request is in flight.
 */
async function runFallbackTask(): Promise<FallbackTaskRun> {
	const envKeys = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
	const setEnv = (key: string, value: string | undefined): void => {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
		} else {
			process.env[key] = value;
			Bun.env[key] = value;
		}
	};
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-model-route-rows-round7-task-"));
	const home = path.join(root, "home");
	const cwd = path.join(home, "work");
	await fsp.mkdir(cwd, { recursive: true });
	setEnv("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "mock-test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const requests: string[] = [];
	let selected = false;
	let published: { model: string | undefined; isFallback: boolean | undefined } = {
		model: undefined,
		isFallback: undefined,
	};
	const ids = ["route-a", "route-b", "route-c"];
	const mocks = ids.map(id =>
		createMockModel({
			id,
			handler: async (): Promise<MockResponse> => {
				requests.push(id);
				if (id === "route-a") return OVERLOADED;
				if (id === "route-b" && !selected) {
					const child = AgentRegistry.global()
						.list()
						.find(ref => ref.id !== MAIN_AGENT_ID && ref.session)?.session;
					const chosen = mocks.find(mock => mock.id === "route-c");
					if (child instanceof AgentSession && chosen) {
						selected = true;
						await withTimeout(child.setModelTemporary(chosen), 5_000, "The selection hung");
					}
				}
				return { content: [`done by ${id}`] };
			},
		}),
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...catalogAvailable(kind)]);
	const catalogFind = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation(
		(provider, id) => (provider === "mock" && mocks.find(mock => mock.id === id)) || catalogFind(provider, id),
	);
	const sessionFile = path.join(root, "child.jsonl");
	try {
		const result = await runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "Review the change and report.",
			index: 0,
			id: "Reviewer",
			modelOverride: "mock/route-a",
			parentAgentId: MAIN_AGENT_ID,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"task.agentIdleTtlMs": 0,
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.maxRetries": 2,
				"retry.modelFallback": true,
				"retry.fallbackChains": { "mock/route-a": ["mock/route-b"] },
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
			}),
			cyberPolicyClosure: new CyberPolicyClosure(),
			sessionFile,
			structured: false,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			onProgress: progress => {
				published = { model: progress.resolvedModel, isFallback: progress.resolvedModelIsFallback };
			},
		});
		return {
			exitCode: result.exitCode,
			error: result.error,
			requests,
			selected,
			receipt: { model: result.resolvedModel, isFallback: result.resolvedModelIsFallback },
			published,
		};
	} finally {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		for (const key of envKeys) setEnv(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		authStorage.close();
		if (fs.existsSync(root)) await removeWithRetries(root);
	}
}
