/**
 * `retry.fallbackReturn: compaction` with a compaction model: when a preferred automatic compaction method fails its
 * request, the next method's summary request is routed as without the hold, as under `cooldown`.
 */
import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	clockAt,
	OPUS_ROUTE,
	routeOf,
	type RowSessionOptions,
	routesOf,
	settle,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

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
			"retry.rateLimitFallbackMaxContextTokens": 1_000_000,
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
		const method = sessionManager.getLoadedBranch().findLast(entry => entry.type === "compaction")?.method;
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
