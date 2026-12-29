/**
 * Model-route regression tests (round 6, findings 17 and 18), each named after its finding
 * (`round 6, finding N (...)`). A side request of the session's
 * conversation (a handoff, a branch summary, an ephemeral side turn) starts from the model the session requests,
 * as the next run does, and is built for the route the router chose for it; a compaction summary asks the router
 * once over every configured summary model and its chain, so it waits only while each of them cools, and its stop
 * names the soonest deadline. Each row runs through a production entry point and fails at 9aa51ddd.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveDialect } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import {
	clockAt,
	expectCooldownStop,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	type RouteRequest,
	requestedOf,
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
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

/**
 * Sonnet names gpt-4o-mini as its compaction model (`compactionModel`): the first summary model of a session on
 * Sonnet, which is the next. GLM sends no native tools (`supportsTools: false`), so the SDK's dialect (`tools.format:
 * auto`) gives it an owned tool dialect.
 */
const rows = useRouteRows({
	name: "model-route-rows-round6-side",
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

/**
 * Sol's reply once it recovers: a handoff document, which needs its `## Goal` section (a handoff without one is
 * rejected); a branch summary and a side turn read it as any text.
 */
const GOAL_DOCUMENT: MockResponse = { content: ["## Goal\nContinue the task on the requested model."] };

/**
 * A session on Sol whose chain names Opus: Sol fails a turn once, Opus serves it, and the session then idles on Opus
 * until Sol's cooldown has ended. `seededLeaf` is the last entry before that turn.
 */
async function idleOnOpusAfterSolRecovered() {
	let seededLeaf = "";
	const session = rows.session({
		model: rows.sol,
		chains: SOL_TO_OPUS,
		maxRetries: 0,
		settings: { "compaction.keepRecentTokens": 1 },
		seed: manager => {
			seededLeaf = seedTurns(manager, rows.sol, 2);
		},
		answer: (model, attempt) => (routeOf(model) === SOL_ROUTE ? (attempt === 1 ? OVERLOADED : GOAL_DOCUMENT) : OK),
	});
	await turn(session.live, "Fail on Sol");
	// The outage: Sol failed, Opus served the turn, and the session serves on Opus while it still requests Sol.
	expect(routesOf(session.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
	expect(session.live.model && routeOf(session.live.model)).toBe(OPUS_ROUTE);
	const requested = requestedOf(session.live);
	expect(requested && routeOf(requested)).toBe(SOL_ROUTE);
	const cooldownEnd = rows.coolingUntil(SOL_ROUTE);
	if (cooldownEnd === undefined) throw new Error("Expected Sol to cool after its failure");
	// A whole millisecond: a cooldown's backoff can end between two, and ids drawn from the clock need one.
	clockAt(Math.ceil(cooldownEnd) + 1_000);
	session.requests.length = 0;
	session.calls.length = 0;
	return { ...session, seededLeaf };
}

/** A session as `rows.session` builds one, with the SDK's tool dialect (`tools.format: auto`) and a `note` tool. */
function dialectSession(model: Model, next: Model) {
	const requests: RouteRequest[] = [];
	const calls: string[] = [];
	const sink = { requests, calls, run: () => 0 };
	const agent = new Agent({
		getApiKey: requestModel => `${requestModel.provider}-test-key`,
		initialState: { model, systemPrompt: ["Test"], tools: [NOTE], messages: [] },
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
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: rows.registry,
		sideStreamFn: rows.recorder(() => OK, "side", sink),
	});
	rows.track(live);
	return { live, requests };
}

/** A session on Sonnet with two turns behind it, whose first summary model is gpt-4o-mini; `answer` replies. */
function summarySession(settings: Record<string, unknown>, answer: (model: Model, attempt: number) => MockResponse) {
	const sonnet = rows.model("anthropic", "claude-sonnet-4-5");
	// The configured compaction model leads the summary candidates.
	expect(sonnet.compactionModel).toBe(MINI_ROUTE);
	return rows.session({
		model: sonnet,
		settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1, ...settings },
		seed: manager => seedTurns(manager, sonnet, 2),
		answer,
	});
}

describe("model-route rows: review round 6, side requests", () => {
	const SIDE_WORK: Array<[string, (live: AgentSession, seededLeaf: string) => Promise<unknown>]> = [
		["a handoff", live => live.compact(undefined, { mode: "handoff" })],
		["a branch summary", (live, seededLeaf) => live.navigateTree(seededLeaf, { summarize: true })],
		["an ephemeral side turn", live => live.runEphemeralTurn({ promptText: "An aside" })],
	];
	for (const [label, send] of SIDE_WORK) {
		it(`round 6, finding 17 (start independent side work from the requested route and build it for the route chosen): after an outage on Sol whose cooldown has ended, ${label} of a session idle on Opus goes to Sol`, async () => {
			const { live, requests, seededLeaf } = await idleOnOpusAfterSolRecovered();

			const sent = await settle(send(live, seededLeaf));

			// The routes of the side requests the provider received, and how the side work ended.
			expect({
				routes: routesOf(requests.filter(request => request.by === "side")),
				error: sent.error instanceof Error ? sent.error.message : sent.error,
			}).toEqual({ routes: [SOL_ROUTE], error: undefined });
		});
	}

	it.each([
		["an owned tool dialect (GLM, no native tools)", "glm", "sol"],
		["native tools (Sol)", "sol", "glm"],
	] as const)(
		"round 6, finding 17 (start independent side work from the requested route and build it for the route chosen): with the session on %s and that route cooling, a side turn the router sends to the next route carries that route's tools",
		async (_label, from, to) => {
			const glm = rows.model("openrouter", "z-ai/glm-4.7");
			// GLM's owned dialect sends no native tools; Sol's wire carries them.
			expect(resolveDialect("auto", glm)).toBeDefined();
			expect(resolveDialect("auto", rows.sol)).toBeUndefined();
			const models = { glm, sol: rows.sol };
			const { live, requests } = dialectSession(models[from], models[to]);
			rows.registry.suppressSelector(routeOf(models[from]), Date.now() + HOUR_MS, "usage: an hour");

			await live.runEphemeralTurn({ promptText: "An aside" });

			const sent = requests.map(request => ({
				route: request.route,
				tools: (request.context.tools ?? []).map(tool => tool.name),
			}));
			expect(sent).toEqual([{ route: routeOf(models[to]), tools: to === "sol" ? [NOTE.name] : [] }]);
		},
	);

	it.each([
		["manual compaction", "manual"],
		["automatic compaction", "auto"],
	] as const)(
		"round 6, finding 18 (compare all eligible summary routes before waiting): with the first summary model on a short quota hold and no chain, %s sends its summary request at once to the next summary model",
		async (_label, path) => {
			const automatic = path === "auto";
			const { live, requests } = summarySession(
				automatic
					? {
							"compaction.enabled": true,
							"compaction.asyncEnabled": false,
							"compaction.autoContinue": false,
							"compaction.thresholdTokens": 2_000,
							"contextPromotion.enabled": false,
						}
					: {},
				// The turn's reply bills a context past the threshold; the summaries are plain answers.
				(model, attempt) =>
					automatic && routeOf(model) === SONNET_ROUTE && attempt === 1
						? { content: ["ok"], usage: { input: 5_000 } }
						: OK,
			);
			const holdEnds = Date.now() + 2_000;
			rows.registry.suppressSelector(MINI_ROUTE, holdEnds, "usage: a short quota hold");

			if (automatic) {
				const ended = Promise.withResolvers<void>();
				live.subscribe(event => {
					if (event.type === "auto_compaction_end") ended.resolve();
				});
				await turn(live, "A turn past the threshold");
				await withTimeout(ended.promise, 15_000, "No automatic compaction ended");
			} else {
				await live.compact();
			}

			const summaries = requests.filter(request => request.by === "side");
			expect(summaries[0]?.route).toBe(SONNET_ROUTE);
			expect(summaries[0]!.at).toBeLessThan(holdEnds);
			expect(routesOf(summaries).filter(route => route === MINI_ROUTE)).toEqual([]);
		},
		20_000,
	);

	it("round 6, finding 18 (compare all eligible summary routes before waiting): with every summary model cooling past the wait bound, manual compaction reports the earliest deadline, not the first summary model's", async () => {
		const { live, calls } = summarySession({}, () => OK);
		const miniEnds = Date.now() + 2 * HOUR_MS;
		const sonnetEnds = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(MINI_ROUTE, miniEnds, "usage: two hours");
		rows.registry.suppressSelector(SONNET_ROUTE, sonnetEnds, "usage: an hour");
		// Every other model the summary candidates can name (a role, the largest window) cools later still.
		for (const model of rows.registry.getAvailable()) {
			const route = routeOf(model);
			if (route !== MINI_ROUTE && route !== SONNET_ROUTE) {
				rows.registry.suppressSelector(route, Date.now() + 5 * HOUR_MS, "usage: five hours");
			}
		}

		const compacted = await settle(live.compact());

		expect(calls).toEqual([]);
		expectCooldownStop(stopOfError(compacted.error), SONNET_ROUTE, sonnetEnds);
	});
});
