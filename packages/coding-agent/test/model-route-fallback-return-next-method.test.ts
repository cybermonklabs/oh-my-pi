/**
 * `retry.fallbackReturn: compaction` with a compaction model: when a compaction method fails its request (an earlier
 * method of the pass, or a native compaction that failed for good this cycle), the next method's request goes where it
 * goes under `cooldown`. A compaction's requests go to the model that serves the session, so the hold changes no
 * compaction request's route, and no failed method ends the hold.
 */
import { expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	clockAt,
	OPUS_ROUTE,
	routeOf,
	type RowSessionOptions,
	routesOf,
	seedTurns,
	settle,
	GPT_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";

const MINUTE_MS = 60_000;
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
// Sonnet's summaries go to Opus first: only then can the hold change a summary's route.
const rows = useRouteRows({
	name: "model-route-fallback-return-next-method",
	extraYml: `  anthropic:
    modelOverrides:
      claude-sonnet-4-5:
        contextWindow: 64000
        compactionModel: ${OPUS_ROUTE}
      claude-sonnet-4-6:
        contextWindow: 64000
        compactionModel: ${OPUS_ROUTE}
`,
});

/** The mock provider carries no HTTP status: {@link detour} puts it on each failure whose text starts with 401 or 429. */
const RATE_LIMITED: MockResponse = {
	stopReason: "error",
	errorMessage: "429 rate_limit_error: This request would exceed your organization's rate limit. retry-after-ms=60000",
};

/** A session on Opus whose provider failures carry the status their text names. */
function detour(options: Partial<RowSessionOptions> & Pick<RowSessionOptions, "answer">) {
	const session = rows.session({
		model: rows.opus,
		...options,
		settings: {
			"retry.rateLimitWalksChain": true,
			"compaction.keepRecentTokens": 1,
			...options.settings,
		},
	});
	const { agent } = session.live;
	const send = agent.streamFn;
	agent.streamFn = async (...request) => {
		const stream = await send(...request);
		const push = stream.push.bind(stream);
		stream.push = event => {
			const status = /^(401|429) /.exec(event.type === "error" ? (event.error.errorMessage ?? "") : "")?.[1];
			if (event.type === "error" && status) event.error.errorStatus = Number(status);
			push(event);
		};
		return stream;
	};
	return session;
}

/** Moves the clock past every cooldown of `route`. */
const pastCooldown = (route: string) => clockAt((rows.coolingUntil(route) ?? Date.now()) + MINUTE_MS);

/** How often the branch records that a failed fallback ended the hold. */
const endings = (manager: { getBranch(): ReadonlyArray<{ type: string; customType?: string }> }) =>
	manager.getBranch().filter(entry => entry.type === "custom" && entry.customType === "fallback-hold-ended").length;

it("the next compaction method after a failed handoff goes to the same route under both settings", async () => {
	const grow: AgentTool = {
		name: "fetch_text",
		label: "Fetch",
		description: "Returns a large tool result",
		parameters: type({}),
		execute: async () => ({
			content: [{ type: "text", text: "REVIEW-LONG-PREFIX lorem ipsum dolor ".repeat(4_000) }],
		}),
	};
	const run = async (fallbackReturn: string) => {
		const handoffRoutes: string[] = [];
		const summaryRoutes: string[] = [];
		let handoffSawCooldown: boolean | undefined;
		const { live, requests, sessionManager } = detour({
			tools: [grow],
			chains: { [OPUS_ROUTE]: [SONNET_ROUTE] },
			settings: {
				"retry.fallbackReturn": fallbackReturn,
				"retry.fallbackReturnMaxTokens": 20_000,
				"compaction.asyncEnabled": false,
				"compaction.enabled": true,
				"compaction.methodOrder": ["handoff", "soft"],
				"compaction.midTurnEnabled": false,
				"compaction.autoContinue": false,
				"compaction.thresholdTokens": 6_000,
			},
			answer(model, attempt, context) {
				const route = routeOf(model);
				if (route === OPUS_ROUTE && attempt === 2) return RATE_LIMITED;
				const last = context.messages.at(-1);
				const text =
					last?.role === "user"
						? typeof last.content === "string"
							? last.content
							: last.content.find(block => block.type === "text")?.text
						: undefined;
				if (text === "REVIEW-GROW while Opus is still cooling") {
					return { content: [{ type: "toolCall", name: "fetch_text", arguments: {} }] };
				}
				if (last?.role === "toolResult" || text?.startsWith("REVIEW-START ") === true) {
					return { content: ["reply to prompt"] };
				}
				if (JSON.stringify(last).includes("Write a handoff document for another instance of yourself.")) {
					// Opus's cooldown ends while the handoff request runs on Sonnet, and that request fails.
					if (handoffRoutes.length === 0) {
						handoffSawCooldown = rows.isCooling(OPUS_ROUTE);
						pastCooldown(OPUS_ROUTE);
					}
					handoffRoutes.push(route);
					return { stopReason: "error", errorMessage: "401 authentication_error: invalid x-api-key" };
				}
				summaryRoutes.push(route);
				return { content: ["## Goal\nShort compaction summary"] };
			},
		});
		await settle(turn(live, "REVIEW-START first on Opus"));
		await settle(turn(live, "REVIEW-START second, Opus returns 429"));
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, SONNET_ROUTE]);
		expect(rows.isCooling(OPUS_ROUTE)).toBe(true);
		await settle(turn(live, "REVIEW-GROW while Opus is still cooling"));
		const method = sessionManager.getBranchView().findLast(entry => entry.type === "compaction")?.method;
		rows.registry.clearSuppressedSelectors();
		expect(handoffSawCooldown).toBe(true);
		expect(new Set(handoffRoutes)).toEqual(new Set([SONNET_ROUTE]));
		expect(method).toBe("soft");
		return summaryRoutes[0];
	};
	const today = await run("cooldown");
	expect(today).toBe(OPUS_ROUTE);
	expect(await run("compaction")).toBe(today);
});

/** Sonnet 4.6 compacts natively; its summaries go to Opus first. */
const NATIVE_SONNET_ROUTE = "anthropic/claude-sonnet-4-6";
const NATIVE_FAILED = () =>
	new compaction.NativeCompactionError(
		new Error("Anthropic compaction response carried no compaction block (stop reason: length)"),
	);

/** A session on Opus, refused once with a 429, now on native-capable Sonnet 4.6 while Opus cools. */
async function onNativeFallback(fallbackReturn: string, settings: Record<string, unknown>) {
	const session = detour({
		chains: { [OPUS_ROUTE]: [NATIVE_SONNET_ROUTE] },
		seed: sessionManager => seedTurns(sessionManager, rows.opus, 8),
		settings: {
			"retry.fallbackReturn": fallbackReturn,
			"retry.fallbackReturnMaxTokens": 0,
			"retry.maxDelayMs": 5,
			"compaction.enabled": true,
			"compaction.midTurnEnabled": false,
			"compaction.autoContinue": false,
			...settings,
		},
		answer: (model, attempt) =>
			routeOf(model) === OPUS_ROUTE && attempt === 2 ? RATE_LIMITED : { content: ["## Goal\nShort summary"] },
	});
	await turn(session.live, "first, on Opus");
	await turn(session.live, "second, refused by Opus");
	expect(routesOf(session.requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, NATIVE_SONNET_ROUTE]);
	expect(rows.isCooling(OPUS_ROUTE)).toBe(true);
	return session;
}

it.each(["blocking", "background"])(
	"the method after a background native compaction that failed for good goes to the same route under both settings (%s pass)",
	async pass => {
		const run = async (fallbackReturn: string) => {
			let maintenance: SessionMaintenance | undefined;
			const check = SessionMaintenance.prototype.checkCompaction;
			const capture = spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(function (
				this: SessionMaintenance,
				...args
			) {
				maintenance = this;
				return check.apply(this, args);
			});
			let session: Awaited<ReturnType<typeof onNativeFallback>>;
			try {
				session = await onNativeFallback(fallbackReturn, {
					"compaction.asyncEnabled": true,
					"compaction.methodOrder": ["remote", "handoff"],
					"compaction.thresholdTokens": 50_000,
				});
			} finally {
				capture.mockRestore();
			}
			const { requests, sessionManager } = session;
			if (!maintenance) throw new Error("no maintenance captured");
			const compact = spyOn(compaction, "compact").mockRejectedValue(NATIVE_FAILED());
			try {
				maintenance.maybeStartSpeculativeCompaction(45_000, 64_000);
				await maintenance.speculationCompletion();
				expect(maintenance.speculationState).toBe("idle");
				expect(compact.mock.calls.map(([, model]) => routeOf(model))).toEqual([NATIVE_SONNET_ROUTE]);
				pastCooldown(OPUS_ROUTE);
				expect(rows.isCooling(OPUS_ROUTE)).toBe(false);
				if (pass === "background") {
					maintenance.maybeStartSpeculativeCompaction(45_000, 64_000);
					await maintenance.speculationCompletion();
					expect(maintenance.speculationState).toBe("armed");
				} else {
					await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: 51_000 });
					expect(sessionManager.getBranchView().findLast(entry => entry.type === "compaction")?.method).toBe(
						"handoff",
					);
				}
				expect(compact).toHaveBeenCalledTimes(1);
				return requests.filter(request => request.by === "side").map(request => request.route);
			} finally {
				compact.mockRestore();
				rows.registry.clearSuppressedSelectors();
			}
		};
		const today = await run("cooldown");
		// The next method's request goes to Sonnet, which serves, under both settings.
		expect(today).toEqual([NATIVE_SONNET_ROUTE]);
		expect(await run("compaction")).toEqual(today);
	},
	25_000,
);

it("/compact remote: the summary after a failed native compaction goes to the same route under both settings", async () => {
	const run = async (fallbackReturn: string) => {
		const { live, requests } = await onNativeFallback(fallbackReturn, { "compaction.asyncEnabled": false });
		pastCooldown(OPUS_ROUTE);
		expect(rows.isCooling(OPUS_ROUTE)).toBe(false);
		const summarize = compaction.compact;
		const compact = spyOn(compaction, "compact").mockImplementation((...args) =>
			compact.mock.calls.length === 1 ? Promise.reject(NATIVE_FAILED()) : summarize(...args),
		);
		try {
			await live.compact(undefined, { mode: "remote" });
			expect(compact).toHaveBeenCalledTimes(2);
			return requests.filter(request => request.by === "side").map(request => request.route);
		} finally {
			compact.mockRestore();
			rows.registry.clearSuppressedSelectors();
		}
	};
	const today = await run("cooldown");
	expect(today[0]).toBe(OPUS_ROUTE);
	expect(await run("compaction")).toEqual(today);
}, 25_000);

it.each(["shake", "snapcompact", "no-reduction"])(
	"a failed background native compaction still routes the method after %s as under cooldown",
	async stage => {
		const run = async (fallbackReturn: string, nativeFailed: boolean) => {
			let maintenance: SessionMaintenance | undefined;
			const check = SessionMaintenance.prototype.checkCompaction;
			const capture = spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(function (
				this: SessionMaintenance,
				...args
			) {
				maintenance = this;
				return check.apply(this, args);
			});
			const intermediate = stage === "no-reduction" ? "soft" : stage;
			let session: Awaited<ReturnType<typeof onNativeFallback>>;
			try {
				session = await onNativeFallback(fallbackReturn, {
					"compaction.asyncEnabled": true,
					"compaction.methodOrder": nativeFailed ? ["remote", intermediate, "handoff"] : [intermediate, "handoff"],
					"compaction.thresholdTokens": 50_000,
				});
			} finally {
				capture.mockRestore();
			}
			const { live, requests, sessionManager } = session;
			if (!maintenance) throw new Error("no maintenance captured");
			// A summary larger than the context it replaces: the soft method does not reduce it.
			const compact = spyOn(compaction, "compact").mockImplementation(async preparation => ({
				summary: "oversized summary ".repeat(40_000),
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			}));
			const scan =
				stage === "snapcompact"
					? spyOn(snapcompact, "scanRenderability").mockReturnValue({
							isSafe: false,
							unrenderableRatio: 1,
						} as never)
					: undefined;
			const ends: string[] = [];
			const unsubscribe = live.subscribe(event => {
				if (event.type === "auto_compaction_end" && event.errorMessage) ends.push(event.errorMessage);
			});
			try {
				if (nativeFailed) {
					compact.mockRejectedValueOnce(NATIVE_FAILED());
					maintenance.maybeStartSpeculativeCompaction(45_000, 64_000);
					await maintenance.speculationCompletion();
					expect(maintenance.speculationState).toBe("idle");
					expect(compact.mock.calls.map(([, model]) => routeOf(model))).toEqual([NATIVE_SONNET_ROUTE]);
				}
				pastCooldown(OPUS_ROUTE);
				expect(rows.isCooling(OPUS_ROUTE)).toBe(false);
				await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: 51_000 });
				expect(ends[0]).toContain(
					stage === "shake"
						? "Auto-shake found nothing"
						: stage === "snapcompact"
							? "no installed font covers the whole transcript"
							: "would not reduce context",
				);
				expect(sessionManager.getBranchView().findLast(entry => entry.type === "compaction")?.method).toBe(
					"handoff",
				);
				const side = requests.filter(request => request.by === "side");
				expect(side.length).toBe(1);
				return side[0]?.route;
			} finally {
				unsubscribe();
				compact.mockRestore();
				scan?.mockRestore();
				rows.registry.clearSuppressedSelectors();
			}
		};
		// With no failed request before it, the handoff goes to Sonnet, which serves; after one, it goes there too.
		expect(await run("compaction", false)).toBe(NATIVE_SONNET_ROUTE);
		const today = await run("cooldown", true);
		expect(today).toBe(NATIVE_SONNET_ROUTE);
		expect(await run("compaction", true)).toBe(today);
	},
	25_000,
);

it("a native failure from before the switch to Opus does not end the hold of the background handoff", async () => {
	const run = async (fallbackReturn: string) => {
		let maintenance: SessionMaintenance | undefined;
		const check = SessionMaintenance.prototype.checkCompaction;
		const capture = spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(function (
			this: SessionMaintenance,
			...args
		) {
			maintenance = this;
			return check.apply(this, args);
		});
		const compact = spyOn(compaction, "compact").mockRejectedValue(NATIVE_FAILED());
		try {
			const { live, requests } = detour({
				model: rows.gpt,
				chains: { [OPUS_ROUTE]: [GPT_ROUTE] },
				seed: sessionManager => seedTurns(sessionManager, rows.gpt, 8),
				settings: {
					"retry.fallbackReturn": fallbackReturn,
					"retry.fallbackReturnMaxTokens": 0,
					"retry.maxDelayMs": 5,
					"compaction.enabled": true,
					"compaction.asyncEnabled": true,
					"compaction.midTurnEnabled": false,
					"compaction.autoContinue": false,
					"compaction.methodOrder": ["remote", "handoff"],
					"compaction.thresholdTokens": 400_000,
				},
				answer: (model, attempt) =>
					routeOf(model) === OPUS_ROUTE && attempt === 1 ? RATE_LIMITED : { content: ["## Goal\nShort summary"] },
			});
			// GPT is the requested model: its background native compaction runs and fails for good.
			await turn(live, "first, on GPT");
			if (!maintenance) throw new Error("no maintenance captured");
			maintenance.maybeStartSpeculativeCompaction(390_000, 922_000);
			await maintenance.speculationCompletion();
			expect(compact.mock.calls.map(([, model]) => routeOf(model))).toEqual([GPT_ROUTE]);
			// The user switches to Opus, which cannot read GPT's native result: `remote` leaves the method order.
			await live.setModel(rows.opus);
			await turn(live, "second, refused by Opus");
			expect(routesOf(requests)).toEqual([GPT_ROUTE, OPUS_ROUTE, GPT_ROUTE]);
			pastCooldown(OPUS_ROUTE);
			expect(rows.isCooling(OPUS_ROUTE)).toBe(false);
			maintenance.maybeStartSpeculativeCompaction(390_000, 922_000);
			await maintenance.speculationCompletion();
			expect(maintenance.speculationState).toBe("armed");
			expect(compact).toHaveBeenCalledTimes(1);
			return {
				side: requests.filter(request => request.by === "side").map(request => request.route),
				ended: endings(live.sessionManager),
			};
		} finally {
			capture.mockRestore();
			compact.mockRestore();
			rows.registry.clearSuppressedSelectors();
		}
	};
	// The handoff goes to GPT, which serves, under both settings, and the native failure ends no hold.
	expect(await run("cooldown")).toEqual({ side: [GPT_ROUTE], ended: 0 });
	expect(await run("compaction")).toEqual({ side: [GPT_ROUTE], ended: 0 });
}, 25_000);
