/**
 * Contract: an advisor keeps the one rule for every fallback within one batch.
 * - A route that already failed the batch is not taken again for it, whatever its cooldown reads,
 *   and a switch does not reset the batch's failure count: two routes that keep failing end the
 *   batch, even when each one's cooldown ends during the other's request.
 * - Before a batch is sent, an advisor on a route in its cooldown (another session sharing the
 *   registry cooled it) moves to a free model of its chain, as a turn of the main session does.
 *   When every route is cooling it sends to none of them: it waits for the soonest cooldown to
 *   end and sends to the route that frees.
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
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const WAIT_MS = 15_000;
const TEN_MINUTES_MS = 10 * 60_000;
/** Past this many requests the provider answers, so a batch that never ends cannot hang the test. */
const REQUEST_CAP = 12;

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

const MAIN = bundled("openai", "gpt-4o-mini");
const ADVISOR_PRIMARY = bundled("anthropic", "claude-sonnet-4-5");
const ADVISOR_FALLBACK = bundled("google", "gemini-2.5-flash");

describe("an advisor's routes within one batch", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		for (const model of [MAIN, ADVISOR_PRIMARY, ADVISOR_FALLBACK]) {
			authStorage.keys.setRuntime(model.provider, "test-key");
		}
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

	/**
	 * A session whose advisor runs on ADVISOR_PRIMARY with `chains`; `fails` says whether the
	 * advisor request it is given (its index and model) fails with a 503. `settled` resolves once the
	 * advisor yields or reports its failure.
	 */
	function startSession(chains: Record<string, string[]>, fails: (index: number, selector: string) => boolean) {
		const requests: string[] = [];
		const requestTimes: number[] = [];
		const advisorMock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: MAIN, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: createMockModel({ handler: { content: ["Primary complete"] } }).stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"advisor.syncBacklog": "1",
			"retry.baseDelayMs": 1,
			"retry.fallbackChains": chains,
		});
		settings.setModelRole("advisor", formatModelString(ADVISOR_PRIMARY));
		const live = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorTools: [],
			advisorStreamFn: (model, context, options) => {
				const selector = formatModelString(model);
				const index = requests.push(selector) - 1;
				requestTimes.push(Date.now());
				if (index < REQUEST_CAP && fails(index, selector)) {
					advisorMock.push({ throw: "overloaded_error: provider returned error 503" });
				} else {
					advisorMock.push({ content: ["advisor ok"] });
				}
				return advisorMock.stream(model, context, options);
			},
		});
		session = live;
		const settled = Promise.withResolvers<void>();
		live.subscribe(event => {
			if (event.type === "advisor_yielded" || (event.type === "notice" && event.source === "advisor")) {
				settled.resolve();
			}
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);
		return { live, requests, requestTimes, settled: settled.promise };
	}

	it("round 3, finding 5 (an advisor retries between two failing routes without end): ends a batch that two failing routes keep failing, even when each cooldown ends during the other's request", async () => {
		// The primary's chain names the fallback, and the fallback's own chain names the primary.
		const chains = {
			advisor: [formatModelString(ADVISOR_FALLBACK)],
			[formatModelString(ADVISOR_FALLBACK)]: [formatModelString(ADVISOR_PRIMARY)],
		};
		// Each request runs ten minutes on the clock, past the cooldown the failure before it left.
		const realNow = Date.now.bind(Date);
		let offsetMs = 0;
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
		const { live, requests, settled } = startSession(chains, () => {
			offsetMs += TEN_MINUTES_MS;
			return true;
		});

		await live.prompt("Review this turn");
		await live.waitForIdle();
		await withTimeout(settled, WAIT_MS, "The advisor batch neither ended nor was answered");

		expect(requests.slice(0, 2)).toEqual([formatModelString(ADVISOR_PRIMARY), formatModelString(ADVISOR_FALLBACK)]);
		// Each route failed once, then the batch's three strikes: never back to a route the batch left.
		expect(requests.length).toBeLessThan(REQUEST_CAP);
		expect(requests.slice(2).every(selector => selector === formatModelString(ADVISOR_FALLBACK))).toBe(true);
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("error");
	}, 30_000);

	it("round 3, finding 7 (the advisor's check before a batch ignores registry cooldowns): moves off a route another session cooled before the batch is sent", async () => {
		const chains = { advisor: [formatModelString(ADVISOR_FALLBACK)] };
		const { live, requests, settled } = startSession(chains, () => false);
		// Another session sharing the registry cooled the advisor's route a moment ago.
		modelRegistry.suppressSelector(formatModelString(ADVISOR_PRIMARY), Date.now() + 60 * 60_000);

		await live.prompt("Review this turn");
		await live.waitForIdle();
		await withTimeout(settled, WAIT_MS, "The advisor did not answer");

		expect(requests).toEqual([formatModelString(ADVISOR_FALLBACK)]);
	});

	// Real time: the advisor waits on a timer for a cooldown a few hundred ms long.
	it.each([
		{ freed: "fallback", primaryCoolsMs: 400, fallbackCoolsMs: 150 },
		{ freed: "primary", primaryCoolsMs: 150, fallbackCoolsMs: 60 * 60_000 },
	] as const)(
		"waits for the soonest cooldown when every route is cooling, then sends to the route it frees ($freed)",
		async ({ freed, primaryCoolsMs, fallbackCoolsMs }) => {
			const chains = { advisor: [formatModelString(ADVISOR_FALLBACK)] };
			const { live, requests, requestTimes, settled } = startSession(chains, () => false);
			// Another session sharing the registry cooled both of the advisor's routes.
			const startedAt = Date.now();
			modelRegistry.suppressSelector(formatModelString(ADVISOR_PRIMARY), startedAt + primaryCoolsMs);
			modelRegistry.suppressSelector(formatModelString(ADVISOR_FALLBACK), startedAt + fallbackCoolsMs);
			const freedRoute = freed === "fallback" ? ADVISOR_FALLBACK : ADVISOR_PRIMARY;
			const freedAt = startedAt + Math.min(primaryCoolsMs, fallbackCoolsMs);

			await live.prompt("Review this turn");
			await live.waitForIdle();
			await withTimeout(settled, WAIT_MS, "The advisor did not answer");

			expect(requests).toEqual([formatModelString(freedRoute)]);
			expect(requestTimes[0]).toBeGreaterThanOrEqual(freedAt);
		},
	);
});
