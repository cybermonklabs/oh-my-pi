/**
 * The advisor rows of LINUX-2309's `c-member-tests`, for the findings of the fourth review of the member
 * (d7d62f1e): the model router chooses an advisor's model as it chooses the session's. An advisor on
 * the last model of its chain still reaches the chain's earlier models, and waits for the soonest
 * cooldown when every model is cooling; a key read that throws passes over the candidate; and a batch
 * ends at its third failed request, whichever route or account each one took.
 *
 * A row that waits for a cooldown runs on the real clock, since the router waits on real timers; each
 * such cooldown is a few hundred milliseconds.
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
const A = bundled("anthropic", "claude-sonnet-4-5");
const B = bundled("google", "gemini-2.5-flash");
const C = bundled("anthropic", "claude-opus-4-5");
const D = bundled("openai", "gpt-4o");
const [a, b, c, d] = [A, B, C, D].map(formatModelString);

describe("c-member-tests rows: the router chooses an advisor's model", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		for (const model of [MAIN, A, B, C, D]) authStorage.keys.setRuntime(model.provider, "test-key");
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
	 * A session whose advisor runs on A with `chains`; `fails` says whether the advisor request it is
	 * given (its index and model) fails with a 503. `settled` resolves once the advisor yields or
	 * reports its failure, and `answered` counts the batches it answered.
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
		settings.setModelRole("advisor", a);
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
		let settled = Promise.withResolvers<void>();
		live.subscribe(event => {
			if (event.type === "advisor_yielded" || (event.type === "notice" && event.source === "advisor")) {
				settled.resolve();
			}
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const batch = async (text: string) => {
			settled = Promise.withResolvers<void>();
			await live.prompt(text);
			await live.waitForIdle();
			await withTimeout(
				settled.promise,
				WAIT_MS,
				`The advisor batch "${text}" neither ended nor was answered`,
			).catch(error => {
				const status = live.getAdvisorStatusOverview().advisors[0]?.status;
				throw new Error(
					`${error instanceof Error ? error.message : error}; requests ${requests.join(", ")}; status ${status}`,
				);
			});
		};
		return { live, requests, requestTimes, batch };
	}

	/** An advisor on C, the last model of A -> B -> C: its first batch failed on A and on B. */
	async function advisorOnLastModel() {
		// A and B fail the first batch once each; later requests fail nowhere.
		const failing = new Set([a, b]);
		const started = startSession({ advisor: [b, c] }, (_index, selector) => failing.delete(selector));
		await started.batch("The first batch");
		expect(started.requests).toEqual([a, b, c]);
		return started;
	}

	it("round 4, finding 5 (an advisor on its chain's last model searches only after it): with A cooling and B free, a batch on cooling C goes to B", async () => {
		const { requests, batch } = await advisorOnLastModel();
		// Past the first batch's cooldowns; then A cools for an hour, and another session cools C.
		const realNow = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + TEN_MINUTES_MS);
		modelRegistry.suppressSelector(a, Date.now() + 60 * 60_000);
		modelRegistry.suppressSelector(c, Date.now() + 60 * 60_000);
		requests.length = 0;

		await batch("The second batch");

		expect(requests).toEqual([b]);
	}, 30_000);

	it("round 4, finding 5 (an advisor on its chain's last model sends at once though every model cools): it waits for the soonest cooldown", async () => {
		const { requests, requestTimes, batch } = await advisorOnLastModel();
		const realNow = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + TEN_MINUTES_MS);
		const startedAt = Date.now();
		modelRegistry.suppressSelector(a, startedAt + 60 * 60_000);
		modelRegistry.suppressSelector(b, startedAt + 300);
		modelRegistry.suppressSelector(c, startedAt + 60 * 60_000);
		requests.length = 0;
		requestTimes.length = 0;

		await batch("The second batch");

		expect(requests).toEqual([b]);
		expect(requestTimes[0]).toBeGreaterThanOrEqual(startedAt + 295);
	}, 30_000);

	it("round 4, finding 6 (a fallback key read that throws loses the review): the advisor passes over that candidate and the review is answered", async () => {
		const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, ...rest) => {
			if (model.provider === B.provider) throw new Error("no account of the session's pool can serve google");
			return getApiKey(model, ...rest);
		});
		const { requests, batch } = startSession({ advisor: [b, c] }, index => index === 0);

		await batch("Review this turn");

		expect(requests).toEqual([a, c]);
	}, 30_000);

	it("round 4, finding 10 (a failed request that switches routes is not counted): a batch ends at its third failed request", async () => {
		// Each request runs ten minutes on the clock, past the cooldown the failure before it left.
		const realNow = Date.now.bind(Date);
		let offsetMs = 0;
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
		const { live, requests, batch } = startSession({ advisor: [b, c, d] }, () => {
			offsetMs += TEN_MINUTES_MS;
			return true;
		});

		await batch("Review this turn");

		expect(requests).toEqual([a, b, c]);
		expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("error");
	}, 30_000);
});
