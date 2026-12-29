import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AnthropicSlowModeFailure, AnthropicSlowModeHooks, AnthropicSlowModeSignal, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../src/config/settings";
import {
	type AnthropicSlowModeLane,
	AnthropicSlowModeLanes,
	formatUsageLimitLabel,
} from "../src/session/anthropic-slow-mode";
import { createSettingsAwareStreamFn } from "../src/session/settings-stream-fn";
import { ModelRegistry } from "../src/config/model-registry";
import { createAgentSession } from "../src/sdk";
import { SessionManager } from "../src/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const LANE = "cred:1";
const OTHER_LANE = "cred:2";
const nowSec = () => Math.floor(Date.now() / 1000);

function signal(overrides: Partial<AnthropicSlowModeSignal>): AnthropicSlowModeSignal {
	return { unifiedLimitClaim: false, overageInUse: false, ...overrides };
}

function wall(resetsAtSec: number, lane = LANE): AnthropicSlowModeFailure {
	return {
		lane,
		httpStatus: 429,
		overloaded: false,
		sentSlow: false,
		waitedMs: 0,
		attempts: 0,
		signal: signal({ offer: "treatment", unifiedResetAtSec: resetsAtSec, unifiedLimitClaim: true }),
	};
}

function slowFailure(overrides: Partial<AnthropicSlowModeFailure>): AnthropicSlowModeFailure {
	return { lane: LANE, httpStatus: 429, overloaded: false, sentSlow: true, waitedMs: 0, attempts: 0, ...overrides };
}

describe("AnthropicSlowModeController", () => {
	let lanes: AnthropicSlowModeLanes;
	let controller: AnthropicSlowModeLane;
	let notices: string[];
	beforeEach(() => {
		lanes = new AnthropicSlowModeLanes();
		controller = lanes.lane(LANE);
		notices = [];
	});
	const hooks = (canAutoAccept?: () => boolean | Promise<boolean>) =>
		lanes.hooks({ canAutoAccept, notify: (_level, message) => notices.push(message) });
	const start = (at = nowSec() + 3_600) => hooks().onFailure(wall(at));
	const failSlow = (details: Partial<AnthropicSlowModeFailure>) => hooks().onFailure(slowFailure(details));

	it("auto-accepts a treatment offer at the session-limit wall and resends immediately", async () => {
		const resetsAt = nowSec() + 3_600;
		const retry = await start(resetsAt);

		expect(retry).toEqual({ delayMs: 0, capacityWait: false });
		expect(controller.isActive()).toBe(true);
		expect(controller.activeResetsAtSec()).toBe(resetsAt);
		expect(notices[0]).toContain("Claude session limit reached — continuing at low priority");
		hooks().observe(signal({ status: "active", budgetUtilization: 0.38 }), LANE);
		// Structured state, no host-formatted time.
		expect(controller.status()).toEqual({ stage: "low_priority", resetsAtSec: resetsAt, allowanceLeftPercent: 62 });
	});

	it("keeps each Claude account's lane separate", async () => {
		await hooks().onFailure(wall(nowSec() + 3_600, LANE));
		expect(hooks().isActive(LANE)).toBe(true);
		expect(hooks().isActive(OTHER_LANE)).toBe(false);

		// The other account's terminal status must not end this account's lane.
		await failSlow({ lane: OTHER_LANE, signal: signal({ status: "weekly_limit" }) });
		expect(hooks().isActive(LANE)).toBe(true);
	});

	it("does not take the lane for a control-arm account or when the sibling gate declines", async () => {
		const resetsAt = nowSec() + 3_600;
		const control = wall(resetsAt);
		control.signal = signal({ offer: "control", unifiedResetAtSec: resetsAt, unifiedLimitClaim: true });
		expect(await hooks().onFailure(control)).toBeUndefined();

		expect(await hooks(() => false).onFailure(wall(resetsAt))).toBeUndefined();
		expect(controller.isActive()).toBe(false);
		// The declined offer is still remembered, so `/slow on` can take it right away.
		expect(controller.accept()).toEqual({ kind: "available", resetsAtSec: resetsAt, resume: false });
		expect(controller.isActive()).toBe(true);
	});

	it("resends with the slow header when a concurrent request wins the auto-accept race", async () => {
		const resetsAt = nowSec() + 3_600;
		const gate = Promise.withResolvers<boolean>();
		const slow = hooks(() => gate.promise).onFailure(wall(resetsAt));
		expect(await start(resetsAt)).toEqual({ delayMs: 0, capacityWait: false });
		gate.resolve(true);
		expect(await slow).toEqual({ delayMs: 0, capacityWait: false });
	});

	it("paces slot_busy and pre-content 529 retries as capacity waits within max-wait, then ends the lane", async () => {
		await start();
		expect(await failSlow({ httpStatus: 529, overloaded: true })).toMatchObject({ capacityWait: true });
		const busy = signal({ status: "slot_busy", retryAfterMs: 10_000, maxWaitMs: 120_000 });

		const retry = await failSlow({ signal: busy });
		expect(retry?.capacityWait).toBe(true);
		expect(retry?.delayMs).toBeGreaterThanOrEqual(7_000);
		expect(retry?.delayMs).toBeLessThanOrEqual(13_000);
		// Never scheduled past the remaining budget.
		const long = signal({ status: "slot_busy", retryAfterMs: 600_000, maxWaitMs: 120_000 });
		expect(await failSlow({ signal: long, waitedMs: 119_000, attempts: 3 })).toEqual({
			delayMs: 1_000,
			capacityWait: true,
			statedMs: 600_000,
		});

		expect(await failSlow({ signal: busy, waitedMs: 120_000, attempts: 6 })).toBeUndefined();
		expect(controller.isActive()).toBe(false);
		const availability = controller.availability();
		expect(availability.kind).toBe("unavailable");
		expect(availability.kind === "unavailable" && availability.reason).toContain("taking a break");
	});

	it.each([
		["weekly_limit", "weekly Claude limit"],
		["budget_exhausted", "allowance is used up"],
		["off", ""],
		["ineligible", ""],
	] as const)("ends the lane when the server reports %s", async (status, reason) => {
		const resetsAt = nowSec() + 3_600;
		const tomorrow = nowSec() + 86_400;
		await start(resetsAt);
		await failSlow({ signal: signal({ status, weeklyResetAtSec: tomorrow, budgetResetAtSec: tomorrow }) });
		expect(controller.isActive()).toBe(false);
		expect(controller.accept()).toMatchObject({ kind: "unavailable", reason: expect.stringContaining(reason) });
		expect(controller.isActive()).toBe(false);
		// A weekly or budget wall also refuses the next session-limit offer.
		if (reason) expect(await start(resetsAt)).toBeUndefined();
	});

	it("honors a user stop for the rest of that window but lets /slow on resume it", async () => {
		const resetsAt = nowSec() + 3_600;
		await start(resetsAt);
		expect(controller.stop("user")).toBe(true);

		expect(await start(resetsAt)).toBeUndefined();
		expect(controller.isActive()).toBe(false);
		expect(controller.accept()).toEqual({ kind: "available", resetsAtSec: resetsAt, resume: true });
		expect(controller.isActive()).toBe(true);
	});

	it("ends when the 5-hour window rolls over or the accepted reset passes", async () => {
		const resetsAt = nowSec() + 3_600;
		await start(resetsAt);
		hooks().observe(signal({ status: "active", fiveHourResetAtSec: resetsAt + 18_000 }), LANE);
		expect(controller.isActive()).toBe(false);

		await hooks().onFailure(wall(nowSec() + 7_200));
		expect(controller.isActive(Date.now() + 7_300_000)).toBe(false);
	});

	describe("wrap-up allowance", () => {
		const graceSignal = (overrides: Partial<AnthropicSlowModeSignal> = {}) =>
			signal({
				graceUtilization: { fiveHour: 0.2, sevenDay: 0 },
				fiveHourResetAtSec: nowSec() + 3_600,
				weeklyResetAtSec: nowSec() + 400_000,
				...overrides,
			});

		it("reports structured wrap-up state and hints only when low priority cannot pick the work up", () => {
			hooks().observe(graceSignal(), LANE);
			expect(controller.status()).toEqual({
				stage: "wrap_up",
				resetsAtSec: expect.any(Number),
				extraUsage: false,
			});
			expect(notices).toHaveLength(1);
			// `/slow on` and the lane is still offerable: low priority carries on, no hint.
			expect(controller.wrapUpHintKey(true)).toBeUndefined();
			// `/slow off`: nothing continues past the allowance.
			const key = controller.wrapUpHintKey(false);
			expect(key).toBeDefined();
			// Later responses in the same window keep its key and stay quiet.
			hooks().observe(graceSignal({ graceUtilization: { fiveHour: 0.6, sevenDay: 0 } }), LANE);
			expect(controller.wrapUpHintKey(false)).toBe(key);
			expect(notices).toHaveLength(1);
		});

		it("hints even with /slow on past the weekly limit, and never when extra usage follows", () => {
			hooks().observe(graceSignal({ graceUtilization: { fiveHour: 0, sevenDay: 0.1 } }), LANE);
			expect(controller.wrapUpHintKey(true)).toBeDefined();
			expect(formatUsageLimitLabel(controller.status())).toContain("wrapping up");

			const extra = new AnthropicSlowModeLanes();
			extra.hooks({}).observe(graceSignal({ overageAllowed: true }), LANE);
			expect(extra.lane(LANE).wrapUpHintKey(false)).toBeUndefined();
			expect(formatUsageLimitLabel(extra.lane(LANE).status())).toBe("limit reached · wrap-up, then extra usage");
		});

		it("closes on a zero reading, and at the wall hands over to low priority", async () => {
			hooks().observe(graceSignal(), LANE);
			hooks().observe(graceSignal({ graceUtilization: { fiveHour: 0, sevenDay: 0 } }), LANE);
			expect(formatUsageLimitLabel(controller.status())).toBeUndefined();

			hooks().observe(graceSignal(), LANE);
			await start();
			expect(controller.isActive()).toBe(true);
			expect(controller.wrapUpHintKey(false)).toBeUndefined();
			expect(notices.at(-1)).toContain("Wrap-up allowance used — continuing at low priority");
			expect(formatUsageLimitLabel(controller.status())).toStartWith("low priority until ");
		});

		it("with /slow off records the offer without taking the lane or sending the slow header", async () => {
			const off = lanes.hooks({ lowPriority: () => false });
			hooks().observe(graceSignal(), LANE);
			expect(await off.onFailure(wall(nowSec() + 3_600))).toBeUndefined();
			expect(controller.isActive()).toBe(false);
			expect(formatUsageLimitLabel(controller.status())).toBeUndefined();
			// A later `/slow on` enters the recorded offer right away.
			expect(controller.accept().kind).toBe("available");
			expect(off.isActive(LANE)).toBe(false);
			expect(hooks().isActive(LANE)).toBe(true);
		});
	});
});

describe("createSettingsAwareStreamFn slow-mode wiring", () => {
	withOfficialAnthropicEndpoint();
	afterEach(() => vi.restoreAllMocks());

	const anthropicModel = { api: "anthropic-messages", provider: "anthropic", id: "claude-sonnet-4-5" } as Model;
	const openaiModel = { api: "openai-responses", provider: "openai", id: "gpt-5" } as Model;

	function capture(mode: "off" | "auto" | undefined) {
		const calls: Array<{ model: Model; hooks: AnthropicSlowModeHooks | undefined }> = [];
		const lanes = new AnthropicSlowModeLanes();
		const seenLanes: string[] = [];
		const fn = createSettingsAwareStreamFn(
			Settings.isolated(mode === undefined ? {} : { "providers.anthropic.slowMode": mode }),
			((model: Model, _context: unknown, options?: { anthropicSlowMode?: AnthropicSlowModeHooks }) => {
				calls.push({ model, hooks: options?.anthropicSlowMode });
				return undefined as never;
			}) as never,
			{ lanes, onLane: lane => seenLanes.push(lane) },
		);
		fn(anthropicModel, { messages: [] }, undefined);
		fn(openaiModel, { messages: [] }, undefined);
		return { calls, lanes, seenLanes };
	}

	it.each([undefined, "off", "auto"] as const)(
		"observes Claude limits and enters the lane only in auto mode (%s)",
		async mode => {
			const { calls, lanes, seenLanes } = capture(mode);
			expect(calls[1]?.hooks).toBeUndefined();
			const hooks = calls[0]?.hooks;
			if (!hooks) throw new Error("Expected Claude's observation hook");
			const retry = await hooks.onFailure(wall(nowSec() + 3_600));
			const active = mode === "auto";
			expect(retry).toEqual(active ? { delayMs: 0, capacityWait: false } : undefined);
			expect(lanes.lane(LANE).isActive()).toBe(active);
			if (active) expect(seenLanes).toEqual([LANE]);
		},
	);

	// A session that limits the sum of its rate-limit waits makes and counts them itself, so the slow lane's wait for
	// capacity after a 429 is its too. An overload is no rate limit: the lane waits it out as before.
	it.each([
		{ name: "hands the turn of a session with a limit", totalMs: 310_000, retryRateLimits: false, handsOver: true },
		{ name: "waits for a side request of that session", totalMs: 310_000, handsOver: false },
		{ name: "waits for the turn of a session with no limit", totalMs: 0, retryRateLimits: false, handsOver: false },
	])("after a 429 for want of capacity, $name", async ({ totalMs, retryRateLimits, handsOver }) => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
		const sleeps = mockSchedulerWaitWithClock();
		const lanes = new AnthropicSlowModeLanes();
		await lanes.hooks({}).onFailure(wall(nowSec() + 3_600));
		const send = createSettingsAwareStreamFn(
			Settings.isolated({ "providers.anthropic.slowMode": "auto", "retry.rateLimitMaxTotalDelayMs": totalMs }),
			undefined,
			{ lanes },
		);
		/** Sends one request whose first answer is `refusal` and whose next ends it; its statuses and long sleeps. */
		const request = async (refusal: { status: number; type: string; slow: string }) => {
			const statuses: number[] = [];
			sleeps.mockClear();
			const stream = await send(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
				{
					apiKey: "sk-ant-oat-test",
					credentialId: 1,
					retryRateLimits,
					fetch: async () => {
						const { status, type } = statuses.length === 0 ? refusal : { status: 400, type: "end" };
						statuses.push(status);
						const headers = { "anthropic-ratelimit-unified-slow-status": refusal.slow };
						return Response.json({ type: "error", error: { type, message: "test" } }, { status, headers });
					},
				},
			);
			const { errorStatus } = await stream.result();
			return {
				statuses,
				errorStatus,
				waits: sleeps.mock.calls.filter(([delayMs]) => Number(delayMs) >= 1_000).length,
			};
		};

		expect(await request({ status: 429, type: "rate_limit_error", slow: "slot_busy" })).toEqual(
			handsOver
				? { statuses: [429], errorStatus: 429, waits: 0 }
				: { statuses: [429, 400], errorStatus: 400, waits: 1 },
		);
		expect(lanes.lane(LANE).isActive()).toBe(true);
		expect(await request({ status: 529, type: "overloaded_error", slow: "active" })).toEqual({
			statuses: [529, 400],
			errorStatus: 400,
			waits: 1,
		});
	});
});

/** An Anthropic reply of one text block, as its server-sent events. */
function served(): Response {
	const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const events = [
		{ type: "message_start", message: { id: "msg_served", usage } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "served" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function refused(message: string, headers: Record<string, string>): Response {
	const error = { type: "rate_limit_error", message };
	return Response.json({ type: "error", error }, { status: 429, headers });
}

describe("a session whose slow lane is busy", () => {
	withOfficialAnthropicEndpoint();
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		try {
			for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		} finally {
			vi.restoreAllMocks();
		}
	});

	/**
	 * One prompt of a whole session on a Claude subscription. Its first request meets the session limit, whose offer
	 * takes the slow lane; the lane then has no capacity once for each of `statedS`, and says in its own header alone
	 * when to ask again (`null`: does not say).
	 */
	async function promptThroughBusyLane(statedS: Array<number | null>, retry: Record<string, unknown>) {
		mockSchedulerWaitWithClock();
		const root = TempDir.createSync("@pi-slow-lane-session-");
		cleanups.push(() => root.removeSync());
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		// The program has one slow lane for each account: an account of its own keeps the runs apart.
		authStorage.keys.setRuntime("anthropic", `sk-ant-oat-${path.basename(root.path())}`);
		const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"), {
			cacheDbPath: root.join("models.db"),
		});
		const { session } = await createAgentSession({
			cwd: root.path(),
			agentDir: root.path(),
			modelRegistry,
			model: modelRegistry.find("anthropic", "claude-sonnet-4-5"),
			sessionManager: SessionManager.inMemory(root.path()),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"providers.anthropic.slowMode": "auto",
				"retry.maxDelayMs": 600_000,
				...retry,
			}),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: [],
			cacheWarming: "off",
		});
		cleanups.push(() => session.dispose());
		const replies = [
			() =>
				refused("This request would exceed your account's rate limit.", {
					"anthropic-ratelimit-unified-slow-offer": "treatment",
					"anthropic-ratelimit-unified-reset": String(nowSec() + 3_600),
					"anthropic-ratelimit-unified-representative-claim": "five_hour",
				}),
			...statedS.map(
				seconds => () =>
					refused("Number of requests has exceeded the rate limit.", {
						"anthropic-ratelimit-unified-slow-status": "slot_busy",
						...(seconds !== null && { "anthropic-ratelimit-unified-slow-retry-after": String(seconds) }),
					}),
			),
		];
		/** Each HTTP request: when it was sent, and whether it asked for the slow lane. */
		const requests: { atMs: number; slow: boolean }[] = [];
		const send = session.agent.streamFn;
		session.agent.streamFn = (model, context, options) =>
			send(model, context, {
				...options,
				fetch: async (_input, init) => {
					const slow = new Headers(init?.headers).get("anthropic-usage-limit") === "slow";
					requests.push({ atMs: Date.now(), slow });
					return (replies[requests.length - 1] ?? served)();
				},
			});
		const sessionWaits: number[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") sessionWaits.push(event.delayMs);
		});
		await session.prompt("Answer.");
		await session.waitForIdle();
		return {
			sessionWaits,
			slow: requests.map(request => request.slow),
			/** The time between the lane's refusal and the request after it. */
			waitedMs: (requests[2]?.atMs ?? 0) - (requests[1]?.atMs ?? 0),
			error: session.getLastAssistantMessage()?.errorMessage,
		};
	}

	it("waits as long as the lane said, and counts it, when the turn limits its waits", async () => {
		const run = await promptThroughBusyLane([100], { "retry.rateLimitMaxTotalDelayMs": 310_000 });

		expect(run.error).toBeUndefined();
		expect(run.slow).toEqual([false, true, true]);
		expect(run.sessionWaits).toEqual([100_000]);
		expect(run.waitedMs).toBeGreaterThanOrEqual(100_000);
		expect(run.waitedMs).toBeLessThan(105_000);
	});

	it("keeps to the time the lane said before when its next refusal names none", async () => {
		const run = await promptThroughBusyLane([300, null], { "retry.rateLimitMaxTotalDelayMs": 400_000 });

		// Another 300 s do not fit the 100 s that are left, so the turn ends at the second refusal.
		expect(run.slow).toEqual([false, true, true]);
		expect(run.sessionWaits).toEqual([300_000]);
		expect(run.error).toContain("rate limit");
	});

	it("leaves the wait to the lane when the turn has no limit", async () => {
		const run = await promptThroughBusyLane([100], {});

		expect(run.error).toBeUndefined();
		expect(run.slow).toEqual([false, true, true]);
		expect(run.sessionWaits).toEqual([]);
		// The lane spreads its own waits by 30 percent.
		expect(run.waitedMs).toBeGreaterThanOrEqual(70_000);
		expect(run.waitedMs).toBeLessThan(135_000);
	});
});
