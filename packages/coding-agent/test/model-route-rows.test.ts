/**
 * Model-route integration tests: when a model fails a turn, the turn goes
 * on in the same session on the next model of the session's fallback chain that is not cooling; the
 * failed model takes a fixed cooldown, and the session returns to its own model when that cooldown ends.
 * OpenAI's `cyber_policy` refusal is one case: it cools every OpenAI route for
 * `retry.cyberPolicyCooldownMs`, and no request goes to one meanwhile.
 *
 * Rows (a) to (g), (i) and (j) run on a chain openai/gpt-6.2-sol -> anthropic/claude-opus-5-5 unless a
 * row names another; the rows `open item N` hold the spike's open items (the route a run takes after a
 * rebuild, across a restart, when no route can serve, for the advisor and the side requests, and the run
 * settings that follow it). Every request goes through pi-ai's `streamSimple`, so the process's
 * model-call guards see it; `requests` records each one that reached a provider. Their control is the
 * member's `sami` base (ba438879), where rows (a) to (g), (j) and the open items fail; row (i) passes
 * at every commit. A row that waits for a cooldown runs on the real clock, since a run waits on real
 * timers: each such cooldown is a few hundred milliseconds.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import { type AssistantMessage, Effort, type Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	advisorBatch,
	clockAt,
	CONTEXT_OVERFLOW,
	CYBER_POLICY,
	countFacts,
	expectCooldownStop,
	HOUR_MS,
	lastAssistant,
	lastRouteStopOf,
	NATIVE_STATE,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	PLACEHOLDER,
	type RouteRequest,
	reopen,
	requestedOf,
	requestText,
	routeOf,
	routesOf,
	rpcPrompt,
	SOL_ROUTE,
	seedRemoteCompaction,
	seedTurns,
	storedOnBranch,
	terminalTurn,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

/** Claude's window in these rows: the history behind the remote compaction is several times larger. */
const CLAUDE_WINDOW = 64_000;
const REMOTE_TURNS = 300;
const PROMPT = "Go on with the proof";
const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

const rows = useRouteRows({
	name: "model-route-rows",
	extraYml: `  anthropic:
    modelOverrides:
      claude-opus-5-5:
        contextWindow: ${CLAUDE_WINDOW}
`,
});

const refusedBySol = (model: Model, attempt: number): MockResponse =>
	model.identity.class === "openai" ? (attempt === 1 ? CYBER_POLICY : OK) : { content: ["answered by Claude"] };

/** No request after the first (the refused one) reached a route the `cyber_policy` cooldown closes. */
function expectNoOpenAiAfterTheRefusal(requests: readonly RouteRequest[]): void {
	expect(requests.slice(1).filter(request => request.family === "openai" || request.family === "unknown")).toEqual([]);
}

/** The compaction's summaries, stubbed: each records the model it ran on. */
function stubSummaries(): Model[] {
	const summarizers: Model[] = [];
	vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
		summarizers.push(model);
		return {
			summary: `SUMMARY by ${model.provider}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		};
	});
	return summarizers;
}

/** A request Claude reads and that fits it: no OpenAI compaction item, no history behind it, under its window. */
function expectReadableFittingClaudeRequest(request: RouteRequest | undefined): void {
	expect(request?.route).toBe(OPUS_ROUTE);
	const sent = requestText(request);
	expect(sent).not.toContain(NATIVE_STATE);
	expect(sent).not.toContain(PLACEHOLDER);
	expect(countFacts(sent)).toBeLessThan(REMOTE_TURNS / 4);
	expect(Math.ceil(JSON.stringify(request!.context).length / 4)).toBeLessThan(CLAUDE_WINDOW * 0.75);
}

describe("model-route rows: a failed turn goes on on the next model of its chain that is not cooling", () => {
	describe("row (a): a context OpenAI compacted remotely, too large for Claude, refused with an empty reply and cyber_policy", () => {
		it.each([
			["with automatic compaction on", true],
			["with automatic compaction off", false],
		] as const)(
			"the turn goes on on Claude in the same session, on a context Claude reads and that fits it (%s)",
			async (_label, autoCompaction) => {
				const summarizers = stubSummaries();
				const executed: string[] = [];
				const note: AgentTool = {
					name: "note",
					label: "Note",
					description: "Records a note",
					parameters: type({}),
					execute: async id => {
						executed.push(id);
						return { content: [{ type: "text", text: "noted" }] };
					},
				};
				const { live, requests } = rows.session({
					model: rows.sol,
					chains: SOL_TO_OPUS,
					tools: [note],
					settings: { "compaction.enabled": autoCompaction, "compaction.methodOrder": ["soft"] },
					seed: manager => seedRemoteCompaction(manager, rows.sol, REMOTE_TURNS),
					answer: (model, attempt) => {
						if (model.identity.class === "openai") return attempt === 1 ? CYBER_POLICY : OK;
						// Claude's first answer of a run calls a tool, so that run makes a second request.
						return attempt % 2 === 1
							? { content: [{ type: "toolCall", name: "note", arguments: {} }] }
							: { content: ["answered by Claude"] };
					},
				});
				// The history behind the remote compaction does not fit Claude.
				const behind = live.buildDisplaySessionContext(rows.opus).messages;
				expect(countFacts(JSON.stringify(behind))).toBe(REMOTE_TURNS);
				expect(Math.ceil(JSON.stringify(behind).length / 4)).toBeGreaterThan(2 * CLAUDE_WINDOW);

				await turn(live, PROMPT);

				expect(requests[0]?.route).toBe(SOL_ROUTE);
				expect(routesOf(requests.slice(1))).toEqual([OPUS_ROUTE, OPUS_ROUTE]);
				expect(requests[1]!.run).toBeGreaterThan(requests[0]!.run);
				expect(requestText(requests[1])).toContain(PROMPT);
				expectReadableFittingClaudeRequest(requests[1]);
				// The route stayed Claude for its run: the tool ran and the run's next request went to Claude.
				expect(executed).toHaveLength(1);
				expect(requests[2]!.run).toBe(requests[1]!.run);
				for (const request of requests.slice(1)) expect(requestText(request)).not.toContain("cyber_policy");
				const branch = live.sessionManager.getBranch();
				for (const entry of branch) {
					if (entry.type === "model_change" && (entry.model === OPUS_ROUTE || entry.fallback !== undefined)) {
						expect(entry.resolvedModelIsFallback).toBe(true);
					}
				}
				// U records the refusal text as the `reason` of a flagged fallback install's cause, never as replayable
				// conversation; its `from` and `trigger` stay in the scan.
				expect(
					JSON.stringify(
						branch.map(entry =>
							entry.type === "model_change" && entry.resolvedModelIsFallback === true && entry.fallback
								? { ...entry, fallback: { ...entry.fallback, reason: undefined } }
								: entry,
						),
					),
				).not.toContain("cyber_policy");
				expect(lastAssistant(live)?.stopReason).toBe("stop");
				expect(summarizers.filter(model => model.identity.class !== "anthropic")).toEqual([]);
				expect(requestedOf(live)?.id).toBe(rows.sol.id);
				expect(live.model?.id).toBe(rows.opus.id);
				expectNoOpenAiAfterTheRefusal(requests);
			},
		);
	});

	describe("row (b): a cyber_policy refusal while Claude is cooling from another failure", () => {
		it("case 1, the cooldown ends within retry.maxDelayMs: the request goes to Claude when it ends", async () => {
			const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: refusedBySol });
			const cooldownEnd = Date.now() + 300;
			rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd, "error: 503 Service Unavailable");

			await turn(live, "Review this change");

			expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(cooldownEnd);
			expect(requestText(requests[1])).toContain("Review this change");
			expect(requestText(requests[1])).not.toContain("cyber_policy");
			expect(lastAssistant(live)?.stopReason).toBe("stop");
		});

		it("case 2, the cooldown ends after retry.maxDelayMs: the turn ends with a retryable code naming the route and its deadline, and no request", async () => {
			const { live, requests, stops } = rows.session({
				model: rows.sol,
				chains: SOL_TO_OPUS,
				settings: { "retry.maxDelayMs": 50 },
				answer: refusedBySol,
			});
			const cooldownEnd = Date.now() + 400;
			rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd, "error: 503 Service Unavailable");

			const result = await rpcPrompt(live, "Review this change");
			await live.waitForIdle();
			await Bun.sleep(Math.max(0, cooldownEnd - Date.now()) + 100);

			expect(routesOf(requests)).toEqual([SOL_ROUTE]);
			expectCooldownStop(lastRouteStopOf(live), OPUS_ROUTE, cooldownEnd);
			expectCooldownStop(
				stops.findLast(stop => stop !== undefined),
				OPUS_ROUTE,
				cooldownEnd,
			);
			expect(result.status).toBe("error");
			expect(result.error?.retryable).toBe(true);
			expect(result.error?.code).toBe("model_cooldown");
			expect(JSON.stringify(result.error)).toContain(OPUS_ROUTE);
			expect(JSON.stringify(result.error)).toContain(String(cooldownEnd));
			expect(storedOnBranch(live, "Review this change")).toBe(true);
			expect(live.isRetrying).toBe(false);
		});
	});

	it("row (c): a reply that streams a tool call and is then refused goes on on Opus 5.5, with neither the reply nor its synthetic result in the context or the stored branch", async () => {
		const MARKER = "REFUSED-REPLY-MARKER";
		const executed: string[] = [];
		const probe: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Records a call",
			parameters: type({ "marker?": "string" }),
			execute: async id => {
				executed.push(id);
				return { content: [{ type: "text", text: "probed" }] };
			},
		};
		const dir = TempDir.createSync("@pi-model-route-rows-c-");
		rows.onCleanup(() => dir.removeSync());
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			tools: [probe],
			sessionManager,
			answer: model =>
				model.identity.class === "openai"
					? {
							content: [{ type: "toolCall", name: "probe", arguments: { marker: MARKER } }],
							stopReason: "error",
							errorMessage: CYBER_POLICY.errorMessage,
						}
					: { content: ["answered by Claude"] },
		});

		await turn(live, "Review this change");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		expect(executed).toEqual([]);
		const sent = requestText(requests[1]);
		expect(sent).toContain("Review this change");
		expect(sent).not.toContain(MARKER);
		expect(sent).not.toContain("cyber_policy");
		expect(JSON.stringify(live.messages)).not.toContain(MARKER);
		const stored = JSON.stringify((await reopen(sessionManager)).buildSessionContext().messages);
		expect(stored).not.toContain(MARKER);
		expect(stored).not.toContain("cyber_policy");
		expect(stored).toContain("answered by Claude");
	});

	describe.each([
		["(d)", SOL_ROUTE, OPUS_ROUTE],
		["(e)", OPUS_ROUTE, SOL_ROUTE],
	] as const)(
		"row %s: the session's model fails with an error that is not a refusal",
		(_row, primaryRoute, fallbackRoute) => {
			it(`the turn goes on on ${fallbackRoute}, prompts inside the cooldown stay there, and the first run after it ends is on ${primaryRoute}`, async () => {
				const primary = primaryRoute === SOL_ROUTE ? rows.sol : rows.opus;
				const startedAt = Date.now();
				const { live, requests } = rows.session({
					model: primary,
					chains: { [primaryRoute]: [fallbackRoute] },
					maxRetries: 0,
					answer: (model, attempt) => (routeOf(model) === primaryRoute && attempt === 1 ? OVERLOADED : OK),
				});

				await turn(live, "Fail on the session's model");
				expect(routesOf(requests)).toEqual([primaryRoute, fallbackRoute]);
				expect(requestedOf(live) && routeOf(requestedOf(live)!)).toBe(primaryRoute);
				// The failed route's fixed cooldown (5 minutes for a failure that states no time).
				const cooldownEnd = rows.coolingUntil(primaryRoute) ?? startedAt + 5 * 60_000;
				expect(cooldownEnd).toBeGreaterThan(Date.now());

				requests.length = 0;
				await turn(live, "Inside the cooldown");
				clockAt(cooldownEnd - 1_000);
				await turn(live, "A second before it ends", { origin: "outside" });
				expect(routesOf(requests)).toEqual([fallbackRoute, fallbackRoute]);

				clockAt(cooldownEnd + 1_000);
				requests.length = 0;
				await live.sendCustomMessage(
					{ customType: "daemon-task", content: "the next task", display: false },
					{ triggerTurn: true },
				);
				await live.waitForIdle();
				expect(routesOf(requests)).toEqual([primaryRoute]);
				expect(live.model && routeOf(live.model)).toBe(primaryRoute);
			});
		},
	);

	it("row (f): a prompt, a message, a daemon prompt and a compaction during a cyber_policy cooldown keep the serving route, then the first prompt after it is on Sol", async () => {
		stubSummaries();
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 2_000 },
			seed: manager => seedTurns(manager, rows.sol, 40),
			answer: refusedBySol,
		});
		await turn(live, "Refused on Sol");
		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);

		await turn(live, "A prompt");
		await live.sendCustomMessage(
			{ customType: "extension-note", content: "a message", display: false },
			{ triggerTurn: true },
		);
		await live.waitForIdle();
		await turn(live, "A daemon prompt", { origin: "outside" });
		await live.compact();
		expect(live.model?.id).toBe(rows.opus.id);
		await turn(live, "A prompt after the compaction");
		expect(routesOf(requests.slice(1))).toEqual(Array(5).fill(OPUS_ROUTE));
		expect(live.cyberPolicyClosure.active).toBe(true);

		// The cooldown ends by its time alone.
		const endsAt = Math.max(live.cyberPolicyClosure.endsAt ?? 0, rows.coolingUntil(SOL_ROUTE) ?? 0);
		expect(endsAt - Date.now()).toBeGreaterThan(HOUR_MS - 60_000);
		clockAt(endsAt + 1_000);
		requests.length = 0;
		await turn(live, "After the cooldown", { origin: "outside" });
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
	});

	describe("row (g): every model of the chain cooling", () => {
		it("the turn after a failure waits for the soonest cooldown and goes on there", async () => {
			const { live, requests } = rows.session({
				model: rows.sol,
				chains: SOL_TO_OPUS,
				maxRetries: 0,
				answer: model => (model.identity.class === "openai" ? OVERLOADED : OK),
			});
			const cooldownEnd = Date.now() + 300;
			rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd);

			await turn(live, "Fail on Sol");

			expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
			expect(requests[1]!.at).toBeGreaterThanOrEqual(cooldownEnd);
			expect(lastAssistant(live)?.stopReason).toBe("stop");
		});

		it("a turn whose every model is cooling waits for the soonest and starts there", async () => {
			const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
			const startedAt = Date.now();
			rows.registry.suppressSelector(SOL_ROUTE, startedAt + 600);
			rows.registry.suppressSelector(OPUS_ROUTE, startedAt + 200);

			await turn(live, "Both are cooling");

			expect(routesOf(requests)).toEqual([OPUS_ROUTE]);
			expect(requests[0]!.at).toBeGreaterThanOrEqual(startedAt + 200);
		});
	});

	it("row (i): an error that starts no walk at sami's tip (a context overflow) ends the turn after its one request to the session's model, the caller's result is the overflow, and nothing cools", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			answer: () => CONTEXT_OVERFLOW,
		});

		const result = await terminalTurn(live, "Too long");

		// One request, to Sol: no same-route repeat and none to the chain.
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(requestText(requests[0])).toContain("Too long");
		// What the caller reads is the overflow: the RPC prompt's result and the session's last reply.
		expect(result.prompt.status).toBe("error");
		expect(result.prompt.error?.message).toContain("prompt is too long");
		expect(result.reply?.stopReason).toBe("error");
		expect(result.reply?.errorMessage).toContain("prompt is too long");
		expect(live.model?.id).toBe(rows.sol.id);
		expect(rows.registry.isSelectorSuppressed(SOL_ROUTE)).toBe(false);
		expect(rows.registry.isSelectorSuppressed(OPUS_ROUTE)).toBe(false);
	});

	it("row (j): a session OpenAI compacted remotely, resumed with Claude as its serving route, sends Claude a context it reads and that fits it in the run's first request", async () => {
		const summarizers = stubSummaries();
		const dir = TempDir.createSync("@pi-model-route-rows-j-");
		rows.onCleanup(() => dir.removeSync());
		const stored = SessionManager.create(dir.path(), dir.path());
		seedRemoteCompaction(stored, rows.sol, REMOTE_TURNS);
		// The resumed session asks for Sol, whose route is cooling: its first run serves on Claude.
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			settings: { "compaction.methodOrder": ["soft"] },
			sessionManager: await reopen(stored),
			answer: () => ({ content: ["answered"] }),
		});

		await turn(live, PROMPT);

		expect(routesOf(requests)).toEqual([OPUS_ROUTE]);
		expect(requestText(requests[0])).toContain(PROMPT);
		expectReadableFittingClaudeRequest(requests[0]);
		expect(summarizers.filter(model => model.identity.class !== "anthropic")).toEqual([]);
		expect(requestedOf(live)?.id).toBe(rows.sol.id);
	});

	it("open item 5 (a resumed tail after a rebuild): a run that resumes unpaired tool calls on a route whose history was rebuilt runs them once and sends their results", async () => {
		stubSummaries();
		const executed: string[] = [];
		const note: AgentTool = {
			name: "note",
			label: "Note",
			description: "Records a note",
			parameters: type({}),
			execute: async id => {
				executed.push(id);
				return { content: [{ type: "text", text: "TAIL-RESULT" }] };
			},
		};
		const sol = rows.sol;
		const tail: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-tail-1", name: "note", arguments: {} }],
			api: sol.api,
			provider: sol.provider,
			model: sol.id,
			stopReason: "toolUse",
			usage: {
				input: 10,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
		const { live, requests } = rows.session({
			model: sol,
			chains: SOL_TO_OPUS,
			tools: [note],
			settings: { "compaction.methodOrder": ["soft"] },
			seed: manager => {
				seedRemoteCompaction(manager, sol, REMOTE_TURNS);
				manager.appendMessage({ role: "user", content: "Take a note", timestamp: Date.now() });
			},
			answer: () => ({ content: ["answered by Claude"] }),
		});
		// The run before stopped after Sol's reply and before its tool call ran: the reply is the agent's last
		// message, its call unpaired (a stored branch drops such a call, so a rebuild from it loses the tail).
		live.sessionManager.appendMessage(tail);
		live.agent.appendMessage(tail);

		// A run goes on from such a tail by running its calls (`Agent.continue`), on the route its hook chooses.
		await live.agent.continue();
		await live.waitForIdle();

		expect({ executed, routes: routesOf(requests) }).toEqual({ executed: ["call-tail-1"], routes: [OPUS_ROUTE] });
		const sent = requestText(requests[0]);
		expect(sent).toContain("call-tail-1");
		expect(sent).toContain("TAIL-RESULT");
		expectReadableFittingClaudeRequest(requests[0]);
	});

	it("open item 6 (cooldowns survive a restart): a session resumed in a new process within the cyber_policy cooldown sends no request to OpenAI", async () => {
		const dir = TempDir.createSync("@pi-model-route-rows-restart-");
		rows.onCleanup(() => dir.removeSync());
		const stored = SessionManager.create(dir.path(), dir.path());
		const first = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			sessionManager: stored,
			answer: refusedBySol,
		});
		await turn(first.live, "Refused on Sol");
		expect(routesOf(first.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		await first.live.dispose();

		// A new process: nothing of the first one's memory is left, only its transcript.
		rows.registry.clearSuppressedSelectors();
		const second = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			sessionManager: await reopen(stored),
			answer: () => ({ content: ["answered after the restart"] }),
		});
		await turn(second.live, "After the restart", { origin: "outside" });
		await turn(second.live, "A second prompt");

		expect(second.calls.filter(route => route.startsWith("openai/"))).toEqual([]);
		expect(routesOf(second.requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE]);
		expect(requestedOf(second.live)?.id).toBe(rows.sol.id);
	});

	it("open item 4 (no route can serve): the run ends with the retryable stop code, keeps the prompt and sends nothing to the cooling route", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const cooldownEnd = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd, "error: 503 Service Unavailable");
		const { live, requests, calls } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			settings: { "retry.maxDelayMs": 60_000 },
			answer: () => OK,
		});

		const result = await rpcPrompt(live, "Nothing can serve this");
		await live.waitForIdle();

		expect(calls).toEqual([]);
		expect(requests).toEqual([]);
		expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, cooldownEnd);
		expect(result.status).toBe("error");
		expect(result.error?.retryable).toBe(true);
		expect(result.error?.code).toBe("model_cooldown");
		expect(storedOnBranch(live, "Nothing can serve this")).toBe(true);
	});

	it("open item 3 (the advisor and a side request take the same choice): with Sol cooling, a compaction's summary and the advisor's batch go to Claude", async () => {
		const { live, requests, calls } = rows.session({
			model: rows.sol,
			chains: { ...SOL_TO_OPUS, advisor: [OPUS_ROUTE] },
			advisor: true,
			roles: { advisor: SOL_ROUTE },
			settings: {
				"advisor.syncBacklog": "1",
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 2_000,
			},
			seed: manager => seedTurns(manager, rows.sol, 40),
			answer: () => ({ content: ["answered"] }),
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);
		// Another session cooled Sol while this one is idle on it: its next side request asks for Sol.
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
		expect(live.model?.id).toBe(rows.sol.id);

		await live.compact();
		await advisorBatch(live, "Review this turn");

		expect(calls.filter(route => route === SOL_ROUTE)).toEqual([]);
		const by = (who: RouteRequest["by"]) => routesOf(requests.filter(request => request.by === who));
		expect(by("agent")).toEqual([OPUS_ROUTE]);
		expect(by("advisor").length).toBeGreaterThan(0);
		expect(new Set(by("advisor"))).toEqual(new Set([OPUS_ROUTE]));
		expect(by("side").length).toBeGreaterThan(0);
		expect(new Set(by("side"))).toEqual(new Set([OPUS_ROUTE]));
	});
	it("open item 3b (automatic compaction takes the same route choice): with Sol cooling, an automatic compaction summary goes to Claude and sends nothing to Sol", async () => {
		const { live, requests, calls } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 2_000,
			},
			seed: manager => seedTurns(manager, rows.sol, 40),
			answer: () => ({ content: ["compacted summary"] }),
		});
		// Catch an unrouted direct completeSimple call (missing sideStreamFn or chooseSideRoute on older bases)
		// so it records the route and fails the row without hitting the network.
		vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			calls.push(routeOf(model));
			return {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: [{ type: "text", text: "unrouted summary" }],
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
		});
		rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);
		expect(live.model?.id).toBe(rows.sol.id);

		await live.runIdleCompaction();

		expect(calls.filter(route => route === SOL_ROUTE)).toEqual([]);
		const side = routesOf(requests.filter(request => request.by === "side"));
		expect(side.length).toBeGreaterThan(0);
		expect(new Set(side)).toEqual(new Set([OPUS_ROUTE]));
		expect(live.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
	});

	it("open item 2 (the run settings follow the route): a run on the chain's model sends that model's effort and fits its window, and the return sends the session's own effort again", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: { [SOL_ROUTE]: [`${OPUS_ROUTE}:low`] },
			extra: { thinkingLevel: Effort.High },
			answer: refusedBySol,
		});

		await turn(live, "Refused on Sol");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		expect(requests[0]!.options?.reasoning).toBe(Effort.High);
		expect(requests[1]!.options?.reasoning).toBe(Effort.Low);
		expect(live.model?.contextWindow).toBe(CLAUDE_WINDOW);

		const endsAt = Math.max(live.cyberPolicyClosure.endsAt ?? 0, rows.coolingUntil(SOL_ROUTE) ?? 0);
		clockAt(endsAt + 1_000);
		requests.length = 0;
		await turn(live, "Back on Sol");
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
		expect(requests[0]!.options?.reasoning).toBe(Effort.High);
		expect(live.model?.contextWindow).toBe(rows.sol.contextWindow);
	});
});
