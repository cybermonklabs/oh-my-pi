/**
 * Model-route regression tests (round 5), one for each of its 22 findings, each named after it
 * (`round 5, finding N (...)`). The design
 * that replaced that member removes most of them by construction: the requested model and the serving
 * route are two fields, one choice at each run's start writes the route (for a session, its advisor, a
 * task subagent and the side requests), one record site cools a failed route after the same-model retry
 * rule, and pi-ai's call guard refuses a cooling route for every caller. A finding the design removes
 * still has a row that shows its behaviour holds. Each row runs through a production entry point and
 * fails at 756d44ac where its finding applies there; finding 10 is a test's assertion, not a behaviour of
 * 756d44ac, and its row (the same as row (i)) passes there.
 */
import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	advisorBatch,
	CONTEXT_OVERFLOW,
	clockAt,
	expectCooldownStop,
	HOUR_MS,
	lastRouteStopOf,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	reopen,
	requestedOf,
	requestText,
	routeOf,
	routesOf,
	rpcPrompt,
	SOL_ROUTE,
	seedTurns,
	settle,
	stopOfError,
	storedOnBranch,
	terminalTurn,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { spawnTaskThenRunAgain } from "./helpers/model-route-rows-startup";
import { joinWorker } from "./helpers/model-route-rows-thread";

const rows = useRouteRows({
	name: "model-route-rows-round5",
	extraYml: `  anthropic:
    modelOverrides:
      claude-opus-5-5:
        contextWindow: 64000
`,
});

const MINI_ROUTE = "openai/gpt-4o-mini";
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const DEEPSEEK_ROUTE = "openrouter/deepseek/deepseek-v4-pro";
const GLM = "openrouter/z-ai/glm-4.7";
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

const requestedRoute = (live: AgentSession) => {
	const requested = requestedOf(live);
	return requested && routeOf(requested);
};
const advisorRequests = (requests: readonly RouteRequest[]) => requests.filter(request => request.by === "advisor");

/** A session on Sol whose chain names Opus, after Sol failed once and the turn went on on Opus; Sol's cooldown end. */
async function afterSolFailed() {
	const session = rows.session({
		model: rows.sol,
		chains: SOL_TO_OPUS,
		maxRetries: 0,
		answer: (model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? OVERLOADED : OK),
	});
	await turn(session.live, "Fail on Sol");
	expect(routesOf(session.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
	const cooldownEnd = Math.max(rows.coolingUntil(SOL_ROUTE) ?? 0, Date.now() + 10 * 60_000);
	session.requests.length = 0;
	session.calls.length = 0;
	return { ...session, cooldownEnd };
}

describe("model-route rows: review round 5", () => {
	it("round 5, finding 1 (keep the later deadline on the owning thread): of two records of one route reaching the owner, an hour and then a worker's five minutes that crossed an older owner broadcast, the hour stands and no run goes to the route before it", async () => {
		const thread = joinWorker(rows, rows.registry);
		const hourLater = Date.now() + HOUR_MS;
		// The owner's two records, each in its own broadcast, both on the link to the worker: another route's, then
		// Sol's hour (a mirror flush is a microtask).
		rows.registry.suppressSelector(MINI_ROUTE, hourLater, "usage: another route's quota");
		await Promise.resolve();
		const older = thread.toWorker.length;
		rows.registry.suppressSelector(SOL_ROUTE, hourLater, "usage: hour");
		await Promise.resolve();
		// A subagent in the worker fails on Sol: five minutes, recorded in the worker and sent to the owner.
		const { live, requests } = thread.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE && attempt === 1
					? { stopReason: "error", errorMessage: "upstream connect error or disconnect/reset before headers" }
					: OK,
		});
		await turn(live, "Fail on Sol");
		// The older broadcast reaches the worker before the owner reads the worker's record.
		thread.deliverToWorker(older);
		await turn(live, "Before the owner reads the record");
		// The owner reads the worker's five minutes after its own hour; every later broadcast reaches the worker.
		thread.deliverToOwner();
		await Promise.resolve();
		thread.deliverToWorker();
		clockAt(Date.now() + 6 * 60_000);
		await turn(live, "Six minutes on");

		expect({
			routes: routesOf(requests),
			owner: rows.coolingUntil(SOL_ROUTE),
			worker: thread.worker.selectorSuppressedUntil(SOL_ROUTE),
		}).toEqual({ routes: [SOL_ROUTE, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE], owner: hourLater, worker: hourLater });
	});

	it("round 5, finding 2 (do not send on the cooling model when no alternative can serve): with Sol cooling past the bound and Opus keyless, the turn ends with Sol's retryable stop and sends nothing", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const cooldownEnd = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd, "error: 503 Service Unavailable");
		const { live, calls } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });

		const result = await rpcPrompt(live, "Nothing can serve this");
		await live.waitForIdle();

		expect(calls).toEqual([]);
		expect(result.error?.retryable).toBe(true);
		expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, cooldownEnd);
	});

	it("round 5, finding 3 (recheck availability after an asynchronous key lookup): a cooldown a sibling records while Sol's key is read keeps the run off Sol", async () => {
		const { live, requests, calls, cooldownEnd } = await afterSolFailed();
		clockAt(cooldownEnd + 1_000);
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, ...rest) => {
			// A sibling's quota failure on Sol lands while this session reads Sol's key.
			if (routeOf(model) === SOL_ROUTE) rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
			return getApiKey(model, ...rest);
		});

		await turn(live, "After Sol's first cooldown");

		expect(routesOf(requests)).toEqual([OPUS_ROUTE]);
		expect(calls.filter(route => route === SOL_ROUTE)).toEqual([]);
	});

	it("round 5, finding 4 (preserve a manual upstream change during a lookup): a person's choice of another @upstream route while a run reads a key serves that pending run, stays the requested model, and the next run serves on it", async () => {
		const cerebras = `${GLM}@cerebras`;
		const together = `${GLM}@together`;
		const all = rows.registry.getAll();
		const cerebrasModel = parseModelPattern(cerebras, all).model;
		const togetherModel = parseModelPattern(together, all).model;
		if (!cerebrasModel || !togetherModel) throw new Error("Expected both routed GLM models to resolve");
		rows.registry.suppressSelector(cerebras, Date.now() + HOUR_MS);
		const { live, requests } = rows.session({
			model: cerebrasModel,
			chains: { [cerebras]: [MINI_ROUTE], [GLM]: [MINI_ROUTE] },
			answer: () => OK,
		});
		const pending = Promise.withResolvers<string | undefined>();
		rows.onCleanup(() => pending.resolve(undefined));
		const keyRead = Promise.withResolvers<void>();
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) => {
			if (routeOf(model) !== MINI_ROUTE) return getApiKey(model, ...rest);
			keyRead.resolve();
			return pending.promise;
		});

		const prompted = live.prompt("The Cerebras route cools");
		await withTimeout(keyRead.promise, 5_000, "No key read of the chain's model");
		await live.setModel(togetherModel);
		pending.resolve("openai-test-key");
		await prompted;
		await live.waitForIdle();
		// The pending run serves the person's route: the choice made for Cerebras before it is never installed.
		expect({ pendingRun: routesOf(requests), serving: live.model && routeOf(live.model) }).toEqual({
			pendingRun: [together],
			serving: together,
		});
		requests.length = 0;
		await turn(live, "On the person's route");

		expect(routesOf(requests)).toEqual([together]);
		expect(requestedRoute(live)).toBe(together);
	});

	it("round 5, finding 5 (do not clear shared quota deadlines on a switch): choosing a model another session cooled leaves its deadline, and no run goes to it before then", async () => {
		const hourLater = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, hourLater, "usage: another session's quota");
		const { live, requests, calls } = rows.session({
			model: rows.sol,
			chains: { [OPUS_ROUTE]: [MINI_ROUTE] },
			answer: () => OK,
		});

		await live.setModel(rows.opus);
		await turn(live, "On the chosen model");

		expect(rows.coolingUntil(OPUS_ROUTE)).toBe(hourLater);
		expect(calls.filter(route => route === OPUS_ROUTE)).toEqual([]);
		expect(routesOf(requests)).toEqual([MINI_ROUTE]);
		expect(requestedRoute(live)).toBe(OPUS_ROUTE);
	});

	it("round 5, finding 6 (keep idle deliveries when a cooldown prevents a turn): a background completion delivered while every route cools past the bound stays in the session and reaches the next turn", async () => {
		const cooldownEnd = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
		rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd);
		const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
		const owner = live.sessionManager.getSessionId();
		const customBefore = live.messages.filter(message => message.role === "custom").length;

		await live.queueLaunchCompletion({
			ev: "completed",
			completionId: "idle-completion",
			owner,
			unit: {
				id: "daemon-id",
				kind: "proc",
				scope: { kind: "session", id: owner },
				key: "route-rows-worker",
				label: "route-rows-worker",
				generation: "1",
				state: "exited",
				pids: [],
				createdAt: 1,
				startedAt: 1,
				exitedAt: 2,
				exitCode: 0,
				restartCount: 0,
				outputBytes: 0,
				owner,
				leases: 0,
				policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" },
				supervised: true,
			},
		});
		await live.waitForIdle();
		expect(routesOf(requests)).toEqual([]);
		expect(live.messages.filter(message => message.role === "custom").length).toBeGreaterThan(customBefore);

		clockAt(cooldownEnd + 1_000);
		await turn(live, "After the cooldown");
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(requestText(requests[0])).toContain("route-rows-worker");
	});

	it("round 5, finding 7 (do not let a late extension record undo a human choice): a person's choice made before an extension records the failed model stays requested, saved and served, while the record cools Sol until the deadline it returns", async () => {
		const LATE = "LATE-RECORD";
		const recorded = Promise.withResolvers<{ untilMs?: number; error?: string }>();
		const lateRecorder: ExtensionFactory = pi => {
			pi.on("agent_end", (event, ctx) => {
				if (!JSON.stringify(event.messages).includes(LATE)) return;
				try {
					const sol = ctx.models.resolve(SOL_ROUTE);
					if (!sol) throw new Error(`${SOL_ROUTE} does not resolve`);
					// 756d44ac named the extension's record `recordFallback`, which returned nothing.
					const models: {
						recordFailure?(model: Model, failure: { reason: string }): number;
						recordFallback?(from: Model, options: { reason: string }): void;
					} = ctx.models;
					if (models.recordFailure) {
						recorded.resolve({ untilMs: models.recordFailure(sol, { reason: "overloaded" }) });
					} else {
						models.recordFallback?.(sol, { reason: "overloaded" });
						recorded.resolve({});
					}
				} catch (error) {
					recorded.resolve({ error: String(error) });
				}
			});
		};
		const dir = TempDir.createSync("@pi-model-route-rows-r5f7-");
		rows.onCleanup(() => dir.removeSync());
		const { live, requests, sessionManager } = await rows.start(
			{
				model: rows.sol,
				extensions: [lateRecorder],
				sessionManager: SessionManager.create(dir.path(), dir.path()),
			},
			{ "retry.maxRetries": 0, "retry.modelFallback": true, "retry.fallbackChains": SOL_TO_OPUS },
			(model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? OVERLOADED : OK),
		);
		await turn(live, "Fail on Sol");
		// Sol's first cooldown ends before the extension's record: from then on the record alone holds Sol.
		// A capacity backoff has jitter: the deadline can be a fraction of a millisecond, and the clock reads whole ones.
		clockAt(Math.ceil(Math.max(rows.coolingUntil(SOL_ROUTE) ?? 0, Date.now())) + 1_000);
		await live.setModel(rows.model("anthropic", "claude-sonnet-4-5"));
		await turn(live, `The extension records Sol's failure now: ${LATE}`);
		const record = await withTimeout(recorded.promise, 5_000, "The extension did not record");
		const readAt = Date.now();
		// Before the record's deadline, a session that asks for Sol sends Sol nothing.
		const other = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
		await turn(other.live, "Another session asks for Sol before the record's deadline");
		const beforeDeadline = {
			cooling: rows.coolingUntil(SOL_ROUTE),
			calls: other.calls,
			routes: routesOf(other.requests),
		};

		// The record's deadline as the registry holds it (756d44ac's record returned none).
		clockAt(Math.ceil(rows.coolingUntil(SOL_ROUTE) ?? record.untilMs ?? readAt) + 1_000);
		await turn(live, "After the record's deadline");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE, SONNET_ROUTE, SONNET_ROUTE]);
		expect(requestedRoute(live)).toBe(SONNET_ROUTE);
		expect(live.model && routeOf(live.model)).toBe(SONNET_ROUTE);
		expect(sessionManager.buildSessionContext().models.default).toBe(SONNET_ROUTE);
		expect(record.error).toBeUndefined();
		expect(record.untilMs).toBeGreaterThan(readAt);
		expect(beforeDeadline).toEqual({ cooling: record.untilMs, calls: [OPUS_ROUTE], routes: [OPUS_ROUTE] });
	});

	it("round 5, finding 8 (surface a blocked turn to its extension caller): a triggered extension message whose every route cools past the bound rejects with the route and its deadline, and stays in the session", async () => {
		const cooldownEnd = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd + 1_000);
		rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd);
		const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });

		const sent = await settle(
			live.sendCustomMessage(
				{ customType: "probe", content: "act on the probe", display: false },
				{ triggerTurn: true },
			),
		);
		await live.waitForIdle();

		expect(routesOf(requests)).toEqual([]);
		expectCooldownStop(stopOfError(sent.error), OPUS_ROUTE, cooldownEnd);
		expect(live.messages.some(message => message.role === "custom" && message.customType === "probe")).toBe(true);
	});

	it("round 5, finding 9 (exclude models that exceed the effort cap before computing a wait): a capped turn does not wait for a cooling model it may not use, and ends naming the model it may", async () => {
		expect(modelSupportsEffortCeiling(rows.model("openrouter", "deepseek/deepseek-v4-pro"), Effort.Low)).toBe(false);
		const solEnds = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, solEnds);
		rows.registry.suppressSelector(DEEPSEEK_ROUTE, Date.now() + 300);
		const { live, calls } = rows.session({
			model: rows.sol,
			chains: { [SOL_ROUTE]: [DEEPSEEK_ROUTE] },
			extra: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
			answer: () => OK,
		});

		await turn(live, "Capped at low effort");

		expect(calls).toEqual([]);
		expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, solEnds);
	});

	it("round 5, finding 10 (assert the terminal result of the no-walk test): a context overflow ends the turn after one request to the session's model, the caller's result is the overflow, and nothing cools", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			answer: () => CONTEXT_OVERFLOW,
		});

		const result = await terminalTurn(live, "Too long");

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(result.prompt.status).toBe("error");
		expect(result.prompt.error?.message).toContain("prompt is too long");
		expect(result.reply?.stopReason).toBe("error");
		expect(result.reply?.errorMessage).toContain("prompt is too long");
		expect(rows.registry.isSelectorSuppressed(SOL_ROUTE)).toBe(false);
		expect(rows.registry.isSelectorSuppressed(OPUS_ROUTE)).toBe(false);
	});

	it("round 5, finding 11 (use the selection result at startup and resume): a list whose every model cools starts, and its first run waits for the soonest cooldown", async () => {
		const startedAt = Date.now();
		rows.registry.suppressSelector(OPUS_ROUTE, startedAt + HOUR_MS);
		rows.registry.suppressSelector(MINI_ROUTE, startedAt + 300);
		const { live, requests } = await rows.start({
			modelPattern: [OPUS_ROUTE, MINI_ROUTE],
			modelPatternFallbackRole: "subagent:held",
			modelPatternDefaultFallbackChain: [],
			exclusiveRetryFallbackRole: "subagent:held",
		});

		await turn(live, "Every model cools");

		expect(routesOf(requests)).toEqual([MINI_ROUTE]);
		expect(requests[0]!.at).toBeGreaterThanOrEqual(startedAt + 300);
		expect(requestedRoute(live)).toBe(OPUS_ROUTE);
	});

	describe("round 5, finding 12 (keep wait and blocked results in credential preflight)", () => {
		it("a keyless model whose keyed alternative cools briefly waits for it and goes on there", async () => {
			rows.authStorage.keys.removeRuntime("anthropic");
			const solEnds = Date.now() + 300;
			rows.registry.suppressSelector(SOL_ROUTE, solEnds);
			const { live, requests } = rows.session({
				model: rows.opus,
				chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
				answer: () => OK,
			});

			await turn(live, "Opus has no key");

			expect(routesOf(requests)).toEqual([SOL_ROUTE]);
			expect(requests[0]!.at).toBeGreaterThanOrEqual(solEnds);
		});

		it("past the bound, it ends with the alternative's retryable stop, not a missing key", async () => {
			rows.authStorage.keys.removeRuntime("anthropic");
			const solEnds = Date.now() + HOUR_MS;
			rows.registry.suppressSelector(SOL_ROUTE, solEnds);
			const { live, requests } = rows.session({
				model: rows.opus,
				chains: { [OPUS_ROUTE]: [SOL_ROUTE] },
				answer: () => OK,
			});

			await turn(live, "Opus has no key");

			expect(routesOf(requests)).toEqual([]);
			expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, solEnds);
		});
	});

	it("round 5, finding 13 (cancel the Fast-to-Standard key lookup): a Stop while Standard's key is read ends the turn, and a key that comes later switches nothing", async () => {
		const fast = rows.model("fireworks", "kimi-k3-fast");
		const standard = `fireworks/${fast.id.replace(/-fast$/, "")}`;
		const { live, requests } = rows.session({
			model: fast,
			maxRetries: 0,
			answer: model => (model.id === fast.id ? { stopReason: "error", errorMessage: "rate limit exceeded" } : OK),
		});
		const pending = Promise.withResolvers<string | undefined>();
		rows.onCleanup(() => pending.resolve(undefined));
		const keyRead = Promise.withResolvers<void>();
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, sessionId, options) => {
			if (routeOf(model) !== standard) return getApiKey(model, sessionId, options);
			keyRead.resolve();
			// The lookup ignores the abort: it is still pending after the Stop.
			return pending.promise;
		});

		const prompted = live.prompt("Fail on Fast").then(
			() => "settled",
			() => "settled",
		);
		await withTimeout(keyRead.promise, 5_000, "No key read of Standard");
		const stopped = live.abort();
		const afterStop = await Promise.race([prompted, Bun.sleep(2_000).then(() => "still waiting")]);
		// Where the Stop waits for the key, the key ends now so that the session can stop; the row fails below.
		if (afterStop !== "settled") pending.resolve(undefined);
		await stopped;
		expect(afterStop).toBe("settled");
		await live.waitForIdle();
		// A valid key comes after the turn settled. What must not follow it has no event to await: a short real
		// wait gives a late switch or request its chance to happen.
		pending.resolve("fireworks-test-key");
		await pending.promise;
		await Bun.sleep(50);
		await live.waitForIdle();

		expect(routesOf(requests)).toEqual([routeOf(fast)]);
		expect(live.model && routeOf(live.model)).toBe(routeOf(fast));
		expect(requestedRoute(live)).toBe(routeOf(fast));
	});

	it("round 5, finding 14 (stop an advisor batch when all quota deadlines exceed the bound): the batch ends with the cooldown and sends nothing", async () => {
		rows.registry.suppressSelector(SONNET_ROUTE, Date.now() + HOUR_MS, "error: 503 Service Unavailable");
		rows.registry.suppressSelector(GEMINI_ROUTE, Date.now() + HOUR_MS, "error: 503 Service Unavailable");
		const { live, requests, calls } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			chains: { advisor: [GEMINI_ROUTE] },
			roles: { advisor: SONNET_ROUTE },
			settings: { "advisor.syncBacklog": "1", "retry.maxDelayMs": 60_000 },
			answer: () => OK,
			advisor: true,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "Review this turn");

		expect(advisorRequests(requests)).toEqual([]);
		expect(calls.filter(route => route === SONNET_ROUTE || route === GEMINI_ROUTE)).toEqual([]);
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("error");
	});

	it("round 5, finding 15 (keep a working listed model reachable during task startup): a task on [A, B] whose A has an unusable key and no chain runs on B, saves A, and goes to A once A's key works", async () => {
		const run = await spawnTaskThenRunAgain({
			modelOverride: ["mock/route-a", "mock/route-b"],
			models: [
				{ provider: "mock", id: "route-a", key: "unusable" },
				{ provider: "mock", id: "route-b", key: "working" },
			],
			workingLater: ["mock/route-a"],
			// A named model may fall back past its list (`task.namedModelFallback`), and A's model-keyed chain is
			// configured empty: at 756d44ac preflight finds B but reports A's failed key (model-resolver.ts:1949), the
			// executor drops B for the startup's deferred resolution (executor.ts:4725-4732, chain fallback on at
			// subagent-session-options.ts:717), and startup refuses on A's empty chain (sdk.ts:3645-3649). A child that
			// adopted B for good would save B and stay on it once A's key works.
			settings: {
				"task.namedModelFallback": true,
				"retry.modelFallback": true,
				"retry.fallbackChains": { "mock/route-a": [] },
			},
		});

		expect(run.spawn).toEqual({ exitCode: 0, error: undefined, requests: ["mock/route-b"] });
		expect({ spawnSpecModel: run.spawnSpecModel, savedDefault: run.savedDefault }).toEqual({
			spawnSpecModel: "mock/route-a",
			savedDefault: "mock/route-a",
		});
		expect(run.later).toEqual({ exitCode: 0, error: undefined, requests: ["mock/route-a"] });
	}, 30_000);

	it("round 5, finding 16 (resume a session whose preferred model still lacks a key): a session started on [A, B] with A keyless resumes headless, asks for A and serves on B", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const dir = TempDir.createSync("@pi-model-route-rows-r5f16-");
		rows.onCleanup(() => dir.removeSync());
		const first = await rows.start({
			modelPattern: `${OPUS_ROUTE},${SOL_ROUTE}`,
			sessionManager: SessionManager.create(dir.path(), dir.path()),
		});
		await turn(first.live, "A has no key");
		expect(routesOf(first.requests)).toEqual([SOL_ROUTE]);

		const resumed = await settle(rows.start({ sessionManager: await reopen(first.sessionManager) }));
		expect(resumed.error).toBeUndefined();
		await turn(resumed.value!.live, "After the restart");

		expect(routesOf(resumed.value!.requests)).toEqual([SOL_ROUTE]);
		expect(requestedRoute(resumed.value!.live)).toBe(OPUS_ROUTE);
	});

	it("round 5, finding 17 (restore the advisor's effort when it is already back on its primary route): an advisor back on A after B failed runs at A's configured effort", async () => {
		const sonnetEnds = Date.now() + 10 * 60_000;
		rows.registry.suppressSelector(SONNET_ROUTE, sonnetEnds);
		let failGemini = false;
		const { live, requests } = rows.session({
			model: rows.model("openai", "gpt-4o-mini"),
			// The advisor's chain names B at low effort, and B's own chain names A bare: at 756d44ac the walk after B's
			// failure reads both chains (the pinned role's, then B's own) and takes the bare A at the effort B had
			// (session-advisors.ts:2322-2329); the restore before the next batch passes A over as the current route
			// (2283-2287), so A stays at low effort.
			chains: { advisor: [`${GEMINI_ROUTE}:low`], [GEMINI_ROUTE]: [SONNET_ROUTE] },
			roles: { advisor: `${SONNET_ROUTE}:high` },
			settings: { "advisor.syncBacklog": "1" },
			answer: () => OK,
			advisor: model => {
				if (routeOf(model) !== GEMINI_ROUTE || !failGemini) return OK;
				// A becomes free just as B first fails; B fails every request of the batch, so no same-model retry
				// of B answers it and the batch walks on. The failure is a reply that ends in error, the kind the
				// advisor's recovery walks the chain for (session-advisors.ts:2202 at 756d44ac).
				if (Date.now() < sonnetEnds) clockAt(sonnetEnds + 1_000);
				return OVERLOADED;
			},
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		await advisorBatch(live, "The first batch, while A cools");
		failGemini = true;
		await advisorBatch(live, "The second batch, B fails");
		failGemini = false;
		await advisorBatch(live, "The third batch");

		const advisor = advisorRequests(requests);
		expect(advisor[0]?.route).toBe(GEMINI_ROUTE);
		expect(advisor[0]?.options?.reasoning).toBe(Effort.Low);
		const onA = advisor.filter(request => request.route === SONNET_ROUTE);
		expect(onA.length).toBeGreaterThanOrEqual(2);
		expect(onA.map(request => request.options?.reasoning)).toEqual(onA.map(() => Effort.High));
	});

	it("round 5, finding 18 (do not leave a successful same-model retry inconsistent with its cooldown): a timeout the same model's retry answers cools nothing, and the next turn stays on it", async () => {
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) =>
			routeOf(model) === OPUS_ROUTE ? Promise.resolve(undefined) : getApiKey(model, ...rest),
		);
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 2,
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE && attempt === 1
					? { stopReason: "error", errorMessage: "Request timed out." }
					: OK,
		});

		await turn(live, "Times out once");
		await turn(live, "The next turn");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, SOL_ROUTE, SOL_ROUTE]);
		expect(rows.registry.isSelectorSuppressed(SOL_ROUTE)).toBe(false);
	});

	it("round 5, finding 19 (return an unsent prompt to the editor): a typed prompt that no route can serve is recorded in the session with the stop, not lost", async () => {
		const cooldownEnd = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
		rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd);
		const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });

		const prompted = await settle(live.prompt("A typed prompt nothing can serve now"));
		await live.waitForIdle();

		expect(prompted.error).toBeUndefined();
		expect(routesOf(requests)).toEqual([]);
		expect(storedOnBranch(live, "A typed prompt nothing can serve now")).toBe(true);
		expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, cooldownEnd);
	});

	it("round 5, finding 20 (stop prompt setup as soon as routing is cancelled): a Stop during the wait for a cooling route ends the turn, and no key is read after it", async () => {
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + 1_500);
		rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + 1_500);
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			settings: { "retry.usageAwareFallback": true },
			answer: () => OK,
		});
		let aborted = false;
		let keyReadsAfterStop = 0;
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) => {
			if (aborted) keyReadsAfterStop++;
			return getApiKey(model, ...rest);
		});

		const prompted = live.prompt("Every route cools").then(
			() => "settled",
			() => "settled",
		);
		// The turn waits for the soonest cooldown, on the real clock.
		await Bun.sleep(200);
		aborted = true;
		await live.abort();
		expect(await Promise.race([prompted, Bun.sleep(1_000).then(() => "still waiting")])).toBe("settled");
		await live.waitForIdle();

		expect(routesOf(requests)).toEqual([]);
		expect(keyReadsAfterStop).toBe(0);
	});

	it("round 5, finding 21 (keep an operator switch made during recovery compaction): the run admitted on Opus sends to Opus while a model a person chooses during the fit stays requested and serves the next run", async () => {
		const compacting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		rows.onCleanup(() => release.resolve());
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			compacting.resolve();
			await release.promise;
			return {
				summary: "SUMMARY",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			};
		});
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			maxRetries: 0,
			settings: { "compaction.methodOrder": ["soft"] },
			seed: manager => seedTurns(manager, rows.sol, 300),
			answer: (model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? OVERLOADED : OK),
		});
		const mini = rows.model("openai", "gpt-4o-mini");

		const prompted = live.prompt("Fail on Sol; Opus needs a compaction").then(
			() => "ended",
			() => "ended",
		);
		const reached = await Promise.race([compacting.promise.then(() => "compacting"), prompted]);
		expect({ reached, routes: routesOf(requests), stop: lastRouteStopOf(live) }).toMatchObject({
			reached: "compacting",
		});
		await live.setModel(mini);
		release.resolve();
		await prompted;
		await live.waitForIdle();
		// The compacting run was admitted on Opus: its requests go to Opus, not to the model chosen during the fit.
		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		requests.length = 0;
		await turn(live, "On the person's choice");

		expect(routesOf(requests)).toEqual([MINI_ROUTE]);
		expect(requestedRoute(live)).toBe(MINI_ROUTE);
		expect(live.model && routeOf(live.model)).toBe(MINI_ROUTE);
	}, 30_000);

	describe("round 5, finding 22 (report temporary cooldown errors to resume and RPC callers)", () => {
		it("a resume whose every route cools past the bound rejects with the retryable stop", async () => {
			const cooldownEnd = Date.now() + HOUR_MS;
			const { live, requests } = rows.session({
				model: rows.sol,
				chains: SOL_TO_OPUS,
				seed: manager => seedTurns(manager, rows.sol, 2),
				answer: () => OK,
			});
			rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
			rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd);

			const resumed = await settle(live.resume());
			await live.waitForIdle();

			expect(routesOf(requests)).toEqual([]);
			expectCooldownStop(stopOfError(resumed.error), SOL_ROUTE, cooldownEnd);
		});

		it("an RPC prompt whose every route cools past the bound reports a retryable error with its code, route and deadline", async () => {
			const cooldownEnd = Date.now() + HOUR_MS;
			rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
			rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd);
			const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });

			const result = await rpcPrompt(live, "Every route cools");

			expect(routesOf(requests)).toEqual([]);
			expect(result.status).toBe("error");
			expect(result.error?.retryable).toBe(true);
			expect(result.error?.code).toBe("model_cooldown");
			expect(result.error?.route).toBe(SOL_ROUTE);
			expect(result.error?.retryAtMs).toBe(cooldownEnd);
		});
	});
});
