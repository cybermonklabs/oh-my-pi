import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	AuthStorage,
	type ListResetCreditsOptions,
	type ResetCreditTarget,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import { claudeUsageProvider } from "@oh-my-pi/pi-ai/usage/claude";
import { isRecord } from "@oh-my-pi/pi-ai/utils";
import { oauthCredential } from "./helpers/uai1";

interface ResetPost {
	path: string;
	body: Record<string, unknown>;
	bearer: string | null;
}

interface ResetState {
	program: "cedar_ember" | "juniper_tide";
	nextGrant: string;
	usable: boolean;
	remaining: number;
	weeklyUsed: number;
	discoveryStatus?: number;
	genericUsageEnabled?: boolean;
	response: unknown;
	responseStatus: number;
	/** Plain `/usage` leaves the programs unevaluated and every reset probe is rate-limited. */
	resetProbeFailing?: boolean;
	postGate?: Promise<void>;
	postArrived?: () => void;
	usageGate?: Promise<void>;
	usageArrived?: () => void;
}

const LOST_RESPONSE = { responseStatus: 502, response: { error: "upstream response lost" } };
const RESET_RESPONSE = { result: "reset", resets_left: 1, cleared: ["five_hour"] };
const DISCOVERY = "?cedar_ember=1&skip_spend=1";

const cleanups: (() => void)[] = [];
// INFRA-3907 trace probe (never for the pull request): the src probes push here; each test prints its records.
const traceRecords: unknown[] = [];
Reflect.set(globalThis, "__trace21932", traceRecords);
let traceTest = 0;
beforeEach(() => {
	traceTest += 1;
	traceRecords.length = 0;
});
afterEach(() => {
	console.error(`TRACE21932 test#${traceTest} ${JSON.stringify(traceRecords)}`);
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function fixture(initial?: Partial<ResetState>) {
	const state: ResetState = {
		program: "cedar_ember",
		nextGrant: "saved-reset",
		usable: true,
		remaining: 2,
		weeklyUsed: 40,
		response: RESET_RESPONSE,
		responseStatus: 200,
		...initial,
	};
	const posts: ResetPost[] = [];
	const usageRequests: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname.endsWith("/reset_rate_limits")) {
				const body: unknown = await request.json();
				if (!isRecord(body)) return new Response("invalid body", { status: 400 });
				posts.push({ path: url.pathname, body, bearer: request.headers.get("authorization") });
				state.postArrived?.();
				await state.postGate;
				return Response.json(state.response, { status: state.responseStatus });
			}
			if (url.pathname === "/api/oauth/usage") {
				usageRequests.push(url.search);
				state.usageArrived?.();
				await state.usageGate;
				// The incident's generic broker usage path is unavailable; live reset discovery still answers.
				if (!url.search && !state.genericUsageEnabled) return new Response("usage throttled", { status: 429 });
				if (state.resetProbeFailing && url.search !== "") {
					return Response.json({ error: "rate_limited" }, { status: 429 });
				}
				if (url.search && state.discoveryStatus) {
					return new Response("discovery throttled", {
						status: state.discoveryStatus,
						headers: { "retry-after": "7" },
					});
				}
				const hour = 3_600_000;
				return Response.json({
					five_hour: { utilization: 100, resets_at: new Date(Date.now() + 2 * hour).toISOString() },
					seven_day: { utilization: state.weeklyUsed, resets_at: new Date(Date.now() + 72 * hour).toISOString() },
					limits: [
						{
							kind: "weekly_scoped",
							percent: 100,
							resets_at: new Date(Date.now() + 72 * hour).toISOString(),
							scope: { model: { display_name: "Fable" } },
						},
					],
					cedar_ember: {
						eligible: state.program === "cedar_ember",
						at_limit: true,
						exhausted: ["five_hour"],
						next_grant_id: state.program === "cedar_ember" && state.usable ? state.nextGrant : null,
						grants:
							state.program === "cedar_ember"
								? [
										{
											id: state.nextGrant,
											label: "Saved session reset",
											resets_total: 2,
											resets_left: state.remaining,
											starts_at: new Date(Date.now() - hour).toISOString(),
											ends_at: new Date(Date.now() + 24 * hour).toISOString(),
											clears: ["five_hour"],
											paused: false,
											usable_now: state.usable,
											use_requires_limit: true,
											percent_used: { five_hour: 100 },
											blocking: [],
										},
									]
								: [],
					},
					juniper_tide: {
						eligible: state.program === "juniper_tide",
						in_experiment: state.program === "juniper_tide",
						available: state.usable && state.remaining > 0,
						arm: state.program === "juniper_tide" ? "reset" : "control",
					},
					...(state.resetProbeFailing ? { cedar_ember: null, juniper_tide: null } : {}),
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	cleanups.push(() => server.stop(true));
	// A shared store (the auth broker) is told when a provider's usage went stale.
	const staleUsageNotices: (string | undefined)[] = [];
	const store = Object.assign(await SqliteAuthCredentialStore.open(":memory:"), {
		invalidateUsageCache: async (provider?: string) => {
			staleUsageNotices.push(provider);
		},
	});
	// Only Claude usage: other default providers could reach the network via host API-key env vars.
	const storage = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
	});
	cleanups.push(() => storage.close());
	await storage.credentials.set(
		"anthropic",
		["org-a", "org-b"].map(orgId =>
			oauthCredential(orgId, {
				access: `token-${orgId}`,
				accountId: "shared-account",
				email: "same@example.com",
				orgId,
			}),
		),
	);
	const account = storage.oauth.accounts("anthropic").find(row => row.orgId === "org-b");
	if (!account) throw new Error("Expected independently stored organization credential");
	const target: ResetCreditTarget = {
		provider: "anthropic",
		credentialId: account.credentialId,
		creditId: "saved-reset",
	};
	const baseUrlResolver = () => server.url.origin;
	return {
		storage,
		posts,
		state,
		usageRequests,
		staleUsageNotices,
		target,
		baseUrlResolver,
		list: (options?: ListResetCreditsOptions) =>
			storage.resets.list({ provider: "anthropic", baseUrlResolver, ...options }),
		redeem: (overrides?: Partial<ResetCreditTarget>) =>
			storage.resets.redeem({ target: { ...target, ...overrides }, baseUrlResolver }),
	};
}

// INFRA-3907 trace probe (never for the pull request): the proposed red. Each test pins Date.now() across the
// usage refresh and the spend, so the spent account's cached report and the spend share, or do not share, one
// millisecond on every run.
describe("Claude saved reset: a report fetched before the spend", () => {
	async function cachedLimitsAfterSpend(spendClockStepMs: number): Promise<string[] | undefined> {
		const f = await fixture({ genericUsageEnabled: true });
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			// The refresh before the spend stamps org-b's cached report with fetchedAt = now.
			await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
			now += spendClockStepMs;
			// The spend stamps spentAt = now: the same millisecond, or the next one.
			expect((await f.redeem()).ok).toBe(true);
		} finally {
			clock.mockRestore();
		}
		// The follow-up refresh is throttled, so the cached report is all that is left.
		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		return reports?.find(report => report.metadata?.orgId === "org-b")?.limits.map(limit => limit.id);
	}

	it("drops the restored 5h limit when the spend comes in the same millisecond", async () => {
		expect(await cachedLimitsAfterSpend(0)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
	});

	it("drops the restored 5h limit when the spend comes one millisecond later", async () => {
		expect(await cachedLimitsAfterSpend(1)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
	});
});
