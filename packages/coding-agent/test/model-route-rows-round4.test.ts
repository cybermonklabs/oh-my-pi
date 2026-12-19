/**
 * The rows of LINUX-2309's `c-member-tests` for the fourth review of the member (d7d62f1e), one for each
 * finding, each named after it (`round 4, finding N (...)`). Under the design that replaced that member a
 * session keeps its requested model apart from the route that serves it, startup and resume write only
 * the requested model (a list `[A, B]` makes A requested and the list its candidates), one choice at
 * each run's start writes the route, and an advisor's batch takes the same choice. Each row holds the
 * behaviour its finding asked for through a production entry point (startup, resume, a task subagent,
 * a prompt, the advisor), and fails at d7d62f1e, where the finding holds.
 */
import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { Effort, type ModelUsageHealth } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { modelSupportsEffortCeiling } from "@oh-my-pi/pi-tui/thinking";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	advisorBatch,
	clockAt,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	reopen,
	requestedOf,
	routeOf,
	routesOf,
	runTaskSubagent,
	SOL_ROUTE,
	seedRemoteCompaction,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({
	name: "model-route-rows-round4",
	extraYml: `  anthropic:
    modelOverrides:
      claude-opus-5-5:
        contextWindow: 64000
`,
});

const MINI_ROUTE = "openai/gpt-4o-mini";
const GEMINI_ROUTE = "google/gemini-2.5-flash";
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const OPUS_4_5_ROUTE = "anthropic/claude-opus-4-5";
const DEEPSEEK_ROUTE = "openrouter/deepseek/deepseek-v4-pro";
const CEREBRAS_ROUTE = "openrouter/z-ai/glm-4.7@cerebras";
const ADVISOR_OVERLOADED = { throw: "overloaded_error: provider returned error 503" };
const HELD = {
	modelPatternFallbackRole: "subagent:held",
	modelPatternDefaultFallbackChain: [],
	exclusiveRetryFallbackRole: "subagent:held",
};

const advisorRoutes = (requests: readonly RouteRequest[]) =>
	routesOf(requests.filter(request => request.by === "advisor"));
const requestedRoute = (live: AgentSession) => {
	const requested = requestedOf(live);
	return requested && routeOf(requested);
};
/** `route` has a configured key that resolves to none (a startup at d7d62f1e gave such a model a five-minute timer). */
function unusableKey(route: string): void {
	const getApiKey = rows.registry.getApiKey.bind(rows.registry);
	vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) =>
		routeOf(model) === route ? Promise.resolve(undefined) : getApiKey(model, ...rest),
	);
}

const USAGE_AWARE = { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "confirm" };

/** The usage of `model` (by its id) is spent until the given reset (epoch ms); every other model's is healthy. */
function usageSpentUntil(resets: Record<string, number>): void {
	vi.spyOn(rows.authStorage.health, "model").mockImplementation(async (_provider, healthOptions) => {
		const resetsAt = healthOptions.modelId === undefined ? undefined : resets[healthOptions.modelId];
		const health: ModelUsageHealth =
			resetsAt !== undefined && Date.now() < resetsAt
				? {
						state: "depleted",
						accounts: [
							{ credentialId: 1, credentialType: "oauth", state: "depleted", resetsAt, remainingFraction: 0.01 },
						],
					}
				: { state: "healthy", accounts: [{ credentialId: 2, credentialType: "oauth", state: "healthy" }] };
		return health;
	});
}

describe("c-member-tests rows: review round 4 of the member (d7d62f1e)", () => {
	it("round 4, finding 1 (task preflight answers a later list entry and hides the failed primary): a task on [A, B] whose A has no working key serves on B and keeps A as its own model", async () => {
		const run = await runTaskSubagent({
			modelOverride: ["mock/route-a", "mock/route-b"],
			ids: ["route-a", "route-b"],
			unusableKeys: ["route-a"],
		});

		expect({ exitCode: run.exitCode, requests: run.requests, servedOnAnother: run.servedOnAnother }).toEqual({
			exitCode: 0,
			requests: ["route-b"],
			servedOnAnother: true,
		});
		if (run.savedDefault !== undefined) expect(run.savedDefault).toBe("mock/route-a");
	}, 30_000);

	describe("round 4, finding 2 (a model whose key fails at startup is replaced without being recorded)", () => {
		it("a list whose first model's provider has no key serves on the next and goes back to the first once its key is there", async () => {
			rows.authStorage.keys.removeRuntime("anthropic");
			const { live, requests } = await rows.start({ modelPattern: `${OPUS_ROUTE},${MINI_ROUTE}` });

			await turn(live, "The first model has no key");
			rows.authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
			await turn(live, "Its key is back");

			expect(routesOf(requests)).toEqual([MINI_ROUTE, OPUS_ROUTE]);
			expect(requestedRoute(live)).toBe(OPUS_ROUTE);
		});

		it("a model whose key fails is served by the parent's model and gone back to once its key is there", async () => {
			rows.authStorage.keys.removeRuntime("anthropic");
			const { live, requests } = await rows.start({
				modelPattern: OPUS_ROUTE,
				modelPatternAuthFallback: MINI_ROUTE,
			});

			await turn(live, "The model has no key");
			rows.authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
			await turn(live, "Its key is back");

			expect(routesOf(requests)).toEqual([MINI_ROUTE, OPUS_ROUTE]);
			expect(requestedRoute(live)).toBe(OPUS_ROUTE);
		});
	});

	it("round 4, finding 3 (a configured chain's startup replacement is saved as the default): the requested model stays the saved default while its chain serves", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const { live, requests, sessionManager } = await rows.start(
			{ modelPattern: OPUS_ROUTE, modelPatternChainFallback: true },
			{ "retry.modelFallback": true, "retry.fallbackChains": { [OPUS_ROUTE]: [MINI_ROUTE] } },
		);

		await turn(live, "The model has no key");

		expect(routesOf(requests)).toEqual([MINI_ROUTE]);
		expect(sessionManager.buildSessionContext().models.default).toBe(OPUS_ROUTE);
		expect(requestedRoute(live)).toBe(OPUS_ROUTE);
	});

	describe("round 4, finding 4 (a saved @upstream route is lost)", () => {
		it("a session on an @upstream route saves it, and a resume asks for that route and serves on it", async () => {
			const dir = TempDir.createSync("@pi-model-route-rows-r4f4-");
			rows.onCleanup(() => dir.removeSync());
			const first = await rows.start({
				modelPattern: CEREBRAS_ROUTE,
				sessionManager: SessionManager.create(dir.path(), dir.path()),
			});
			await turn(first.live, "On the Cerebras route");
			expect(routesOf(first.requests)).toEqual([CEREBRAS_ROUTE]);

			const resumed = await rows.start({ sessionManager: await reopen(first.sessionManager) });
			await turn(resumed.live, "After the restart");

			expect(routesOf(resumed.requests)).toEqual([CEREBRAS_ROUTE]);
			expect(requestedRoute(resumed.live)).toBe(CEREBRAS_ROUTE);
		});

		it("an explicit list saves its first model with its @upstream route", async () => {
			const { live, requests, sessionManager } = await rows.start({
				modelPattern: [CEREBRAS_ROUTE, MINI_ROUTE],
				...HELD,
			});

			await turn(live, "On the list's first model");

			expect(routesOf(requests)).toEqual([CEREBRAS_ROUTE]);
			expect(sessionManager.buildSessionContext().models.default).toBe(CEREBRAS_ROUTE);
		});
	});

	describe("the advisor", () => {
		const settings = { "advisor.syncBacklog": "1" };

		/** An advisor whose first batch failed on A and on B, so it served on C, the last model of A -> B -> C. */
		async function advisorOnLastModel() {
			const failing = new Set([SONNET_ROUTE, GEMINI_ROUTE]);
			const session = rows.session({
				model: rows.model("openai", "gpt-4o-mini"),
				chains: { advisor: [GEMINI_ROUTE, OPUS_4_5_ROUTE] },
				roles: { advisor: SONNET_ROUTE },
				settings,
				answer: () => OK,
				advisor: model => (failing.delete(routeOf(model)) ? ADVISOR_OVERLOADED : OK),
			});
			expect(session.live.setAdvisorEnabled(true)).toBe(true);
			await advisorBatch(session.live, "The first batch");
			expect(advisorRoutes(session.requests)).toEqual([SONNET_ROUTE, GEMINI_ROUTE, OPUS_4_5_ROUTE]);
			// Past the first batch's cooldowns.
			clockAt(Date.now() + 30 * 60_000);
			session.requests.length = 0;
			return session;
		}

		it("round 4, finding 5 (an advisor on its chain's last model searches only after it): with A cooling and B free, the batch goes to B, not to cooling C", async () => {
			const { live, requests, calls } = await advisorOnLastModel();
			rows.registry.suppressSelector(SONNET_ROUTE, Date.now() + HOUR_MS);
			rows.registry.suppressSelector(OPUS_4_5_ROUTE, Date.now() + HOUR_MS);
			calls.length = 0;

			await advisorBatch(live, "The second batch");

			expect(advisorRoutes(requests)).toEqual([GEMINI_ROUTE]);
			expect(calls.filter(route => route === OPUS_4_5_ROUTE)).toEqual([]);
		});

		it("round 4, finding 5 (an advisor on its chain's last model sends at once though every model cools): the batch waits for the soonest cooldown", async () => {
			const { live, requests } = await advisorOnLastModel();
			const startedAt = Date.now();
			rows.registry.suppressSelector(SONNET_ROUTE, startedAt + HOUR_MS);
			rows.registry.suppressSelector(GEMINI_ROUTE, startedAt + 300);
			rows.registry.suppressSelector(OPUS_4_5_ROUTE, startedAt + HOUR_MS);

			await advisorBatch(live, "The second batch");

			expect(advisorRoutes(requests)).toEqual([GEMINI_ROUTE]);
			expect(requests.find(request => request.by === "advisor")!.at).toBeGreaterThanOrEqual(startedAt + 300);
		});

		it("round 4, finding 6 (a fallback key read that throws loses the review): the advisor passes over that candidate and the review is answered", async () => {
			const getApiKey = rows.registry.getApiKey.bind(rows.registry);
			vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) => {
				if (model.provider === "google") throw new Error("no account of the session's pool can serve google");
				return getApiKey(model, ...rest);
			});
			let first = true;
			const { live, requests } = rows.session({
				model: rows.model("openai", "gpt-4o-mini"),
				chains: { advisor: [GEMINI_ROUTE, OPUS_4_5_ROUTE] },
				roles: { advisor: SONNET_ROUTE },
				settings,
				answer: () => OK,
				advisor: () => {
					if (!first) return OK;
					first = false;
					return ADVISOR_OVERLOADED;
				},
			});
			expect(live.setAdvisorEnabled(true)).toBe(true);

			await advisorBatch(live, "Review this turn");

			expect(advisorRoutes(requests)).toEqual([SONNET_ROUTE, OPUS_4_5_ROUTE]);
			expect(live.getAdvisorStatusOverview().advisors[0]?.status).not.toBe("error");
		});

		it("round 4, finding 10 (a failed request that switches routes is not counted): a batch ends at its third failed request", async () => {
			const { live, requests } = rows.session({
				model: rows.model("openai", "gpt-4o-mini"),
				chains: { advisor: [GEMINI_ROUTE, OPUS_4_5_ROUTE, MINI_ROUTE] },
				roles: { advisor: SONNET_ROUTE },
				settings,
				answer: () => OK,
				// Each failed request runs ten minutes on the clock, past the cooldown the failure before it left;
				// past six failures a route answers, so a batch that never ends cannot hang the row.
				advisor: (_model, attempt) => {
					clockAt(Date.now() + 10 * 60_000);
					return attempt > 6 ? OK : ADVISOR_OVERLOADED;
				},
			});
			expect(live.setAdvisorEnabled(true)).toBe(true);

			await advisorBatch(live, "Review this turn");

			// Sonnet's cooldown ended during Gemini's request, so the walk after Gemini goes back to it (builder gap B
			// of round 8); the batch still ends at that third failed request.
			expect(advisorRoutes(requests)).toEqual([SONNET_ROUTE, GEMINI_ROUTE, SONNET_ROUTE]);
			expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("error");
		}, 30_000);
	});

	it("round 4, finding 7 (a `!command` key read ignores the turn's abort): an abort ends a turn whose route choice waits on a key read that never reads the signal", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: { [SOL_ROUTE]: [OPUS_ROUTE] },
			maxRetries: 0,
			answer: (model, attempt) =>
				routeOf(model) === SOL_ROUTE && attempt === 1
					? { stopReason: "error", errorMessage: "503 Service Unavailable" }
					: OK,
		});
		await turn(live, "Fail on Sol");
		clockAt(Math.max(rows.coolingUntil(SOL_ROUTE) ?? 0, Date.now() + 10 * 60_000) + 1_000);
		// Sol's key is a command that has not answered, and does not read the abort signal.
		const pending = Promise.withResolvers<string | undefined>();
		rows.onCleanup(() => pending.resolve(undefined));
		const keyRead = Promise.withResolvers<void>();
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, ...rest) => {
			if (routeOf(model) !== SOL_ROUTE) return getApiKey(model, ...rest);
			keyRead.resolve();
			return pending.promise;
		});
		requests.length = 0;

		const prompted = live.prompt("After the cooldown").then(
			() => "settled",
			() => "settled",
		);
		await Promise.race([keyRead.promise, Bun.sleep(2_000)]);
		await live.abort();

		expect(await Promise.race([prompted, Bun.sleep(2_000).then(() => "still waiting")])).toBe("settled");
		expect(routesOf(requests)).toEqual([]);
	});

	it("round 4, finding 8 (earlier list entries are tried only while the primary's timer runs): a session on a list's third model goes to the second once its cooldown ends, though the first has no key", async () => {
		unusableKey(OPUS_ROUTE);
		const geminiResets = Date.now() + 10 * 60_000;
		usageSpentUntil({ "gemini-2.5-flash": geminiResets });
		const { live, requests } = await rows.start(
			{ modelPattern: [OPUS_ROUTE, GEMINI_ROUTE, MINI_ROUTE], ...HELD },
			USAGE_AWARE,
		);

		await turn(live, "The first has no key, the second cools");
		clockAt(geminiResets + 1_000);
		await turn(live, "The second's cooldown ended");

		expect(routesOf(requests)).toEqual([MINI_ROUTE, GEMINI_ROUTE]);
	});

	it("round 4, finding 9 (the step back along the list skips the effort cap): a capped session never goes to a list model with no effort under its cap", async () => {
		// DeepSeek V4 Pro reasons at high effort only: no effort at or under the session's low cap.
		expect(modelSupportsEffortCeiling(rows.model("openrouter", "deepseek/deepseek-v4-pro"), Effort.Low)).toBe(false);
		// Sonnet's key resolves to none, so the run serves further down the list; DeepSeek's usage resets soon.
		unusableKey(SONNET_ROUTE);
		const deepseekResets = Date.now() + 2 * 60_000;
		usageSpentUntil({ "deepseek/deepseek-v4-pro": deepseekResets });
		const { live, requests, calls } = await rows.start(
			{
				modelPattern: [SONNET_ROUTE, DEEPSEEK_ROUTE, MINI_ROUTE],
				thinkingLevel: "low",
				thinkingLevelCeiling: "low",
				...HELD,
			},
			USAGE_AWARE,
		);

		await turn(live, "The first cools; the second cannot honor the cap");
		clockAt(deepseekResets + 1_000);
		await turn(live, "The second's cooldown ended");

		expect(routesOf(requests)).toEqual([MINI_ROUTE, MINI_ROUTE]);
		expect(calls.filter(route => route === DEEPSEEK_ROUTE)).toEqual([]);
	});

	it("round 4, finding 11 (a rolled-back switch knows messages by role, time and custom type): two notes alike in those stay, each once, in the context and on the branch", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: { [SOL_ROUTE]: [OPUS_ROUTE] },
			maxRetries: 0,
			settings: { "compaction.methodOrder": ["soft"] },
			seed: manager => seedRemoteCompaction(manager, rows.sol, 300),
			// An ordinary outage of Sol walks the turn to Claude at once.
			answer: model => (model.identity.class === "openai" ? OVERLOADED : { content: ["answered by Claude"] }),
		});
		const timestamp = Date.now();
		const writeNote = (content: string) => {
			live.agent.appendMessage({ role: "custom", customType: "test-note", content, display: false, timestamp });
			live.sessionManager.appendCustomMessageEntry("test-note", content, false, undefined, undefined, timestamp);
		};
		// Claude cools briefly, so the turn waits, and the first note comes then.
		rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + 100);
		let first = false;
		live.subscribe(event => {
			if (event.type !== "auto_retry_start" || first) return;
			first = true;
			writeNote("the first note");
		});
		// The second note comes while the context is fitted to Claude; no compaction can fit it.
		let second = false;
		vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
			if (!second) {
				second = true;
				writeNote("the second note");
			}
			throw new Error("400 invalid_request_error: prompt is too long");
		});

		await turn(live, "Go on with the proof");

		expect(first && second).toBe(true);
		for (const content of ["the first note", "the second note"]) {
			const isNote = (message: { role: string; content?: unknown }) =>
				message.role === "custom" && message.content === content;
			expect(live.messages.filter(isNote)).toHaveLength(1);
			expect(live.sessionManager.buildSessionContext().messages.filter(isNote)).toHaveLength(1);
		}
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
	});

	describe("round 4, finding 12 (a Fast degrade waits for Standard's first deadline and overrides a person's choice)", () => {
		function startFast() {
			const fast = rows.model("fireworks", "kimi-k3-fast");
			const standard = `fireworks/${fast.id.replace(/-fast$/, "")}`;
			const session = rows.session({
				model: fast,
				maxRetries: 0,
				answer: model => (model.id === fast.id ? { stopReason: "error", errorMessage: "rate limit exceeded" } : OK),
			});
			return { ...session, fast, standard };
		}

		it("waits for Standard's deadline as another session moved it on, then goes on there", async () => {
			const { live, requests, fast, standard } = startFast();
			const startedAt = Date.now();
			rows.registry.suppressSelector(standard, startedAt + 200);
			// Another session's failure moves Standard's deadline on while this turn waits.
			const moved = setTimeout(() => rows.registry.suppressSelector(standard, startedAt + 500), 100);
			rows.onCleanup(() => clearTimeout(moved));

			await turn(live, "Fail on Fast");

			expect(routesOf(requests)).toEqual([routeOf(fast), standard]);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(startedAt + 500);
		});

		it("leaves a model a person chose during the wait", async () => {
			const { live, requests, standard } = startFast();
			const startedAt = Date.now();
			rows.registry.suppressSelector(standard, startedAt + 300);
			const mini = rows.model("openai", "gpt-4o-mini");
			let chosen: Promise<unknown> | undefined;
			const choose = setTimeout(() => {
				chosen = live.setModel(mini);
			}, 100);
			rows.onCleanup(() => clearTimeout(choose));

			await turn(live, "Fail on Fast");
			await chosen;
			// Past Standard's cooldown: no request goes to it after the person's choice.
			await Bun.sleep(Math.max(0, startedAt + 400 - Date.now()));
			await turn(live, "On the person's choice");

			expect(routesOf(requests)).not.toContain(standard);
			expect(routesOf(requests).at(-1)).toBe(MINI_ROUTE);
			expect(live.model && routeOf(live.model)).toBe(MINI_ROUTE);
		});
	});

	it("round 4, finding 13 (a startup credential skip writes five minutes over a longer cooldown): the longer cooldown of a list's first model stands", async () => {
		unusableKey(OPUS_ROUTE);
		const hourLater = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(OPUS_ROUTE, hourLater);
		const { live, requests } = await rows.start({ modelPattern: [OPUS_ROUTE, MINI_ROUTE], ...HELD });

		await turn(live, "The first has no key and cools");

		expect(routesOf(requests)).toEqual([MINI_ROUTE]);
		expect(rows.coolingUntil(OPUS_ROUTE)).toBe(hourLater);
	});
});
