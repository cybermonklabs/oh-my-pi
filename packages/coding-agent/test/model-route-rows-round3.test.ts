/**
 * The rows of LINUX-2309's `c-member-tests` for the third review of the member (7f9a840a), one for each
 * finding, each named after it (`round 3, finding N (...)`). The design that replaced that member
 * removes most of these paths: a session keeps its requested model apart from the route that serves
 * it, one choice at each run's start writes the route, one record site cools a failed route, and an
 * extension records a failure and makes no switch (`ctx.models.recordFailure`). Each row holds the
 * behaviour its finding asked for through the entry points a session has now (a prompt, an
 * extension's record, startup, resume, the advisor), and fails at 7f9a840a, where the finding holds.
 * The finding on the safety of the cross-provider continuation is not a row: the owner decided that a
 * refused turn goes on on the next model (dispatch://LINUX-1863/comment/52e41250-07ea-467b-84e0-73756d2e370f).
 */
import { describe, expect, it, vi } from "bun:test";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	advisorBatch,
	CYBER_POLICY,
	clockAt,
	HOUR_MS,
	OK,
	OPUS_ROUTE,
	OVERLOADED,
	reopen,
	requestedOf,
	type RouteRequest,
	routeOf,
	routesOf,
	SOL_ROUTE,
	seedRemoteCompaction,
	settle,
	stopOfError,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({
	name: "model-route-rows-round3",
	extraYml: `  anthropic:
    modelOverrides:
      claude-opus-5-5:
        contextWindow: 64000
`,
});

const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const GLM = "openrouter/z-ai/glm-4.7";
const FILTERED = "FILTERED-BY-THE-EXTENSION";

/** What {@link filterRecorder}'s extension did with a filtered reply: the route it recorded, or why it could not. */
interface FilterRecord {
	route?: string;
	untilMs?: number;
	error?: string;
}

/**
 * An extension that reads a reply carrying {@link FILTERED} as a content filter's failure and records it
 * on the serving route (`ctx.models.recordFailure(ctx.models.current())`, as pi-legion does); `handled`
 * resolves with what it did once it handled such a reply.
 */
function filterRecorder(): { extension: ExtensionFactory; handled: () => Promise<FilterRecord> } {
	let handled = Promise.withResolvers<FilterRecord>();
	const extension: ExtensionFactory = pi => {
		pi.on("agent_end", (event, ctx) => {
			if (!JSON.stringify(event.messages).includes(FILTERED)) return;
			const record: FilterRecord = {};
			try {
				const current = ctx.models.current();
				record.route = current && routeOf(current);
				if (current)
					record.untilMs = ctx.models.recordFailure(current, { reason: "a content filter ended the reply" });
			} catch (error) {
				record.error = String(error);
			} finally {
				handled.resolve(record);
			}
		});
	};
	return {
		extension,
		handled: async () => {
			const record = await withTimeout(handled.promise, 5_000, "The extension did not handle the filtered reply");
			handled = Promise.withResolvers<FilterRecord>();
			return record;
		},
	};
}

/** The latest deadline among `routes`' cooldowns (the registry's), or `fallback` where none can be read. */
function latestCooldown(routes: readonly string[], fallback: number): number {
	const ends = routes.map(route => rows.coolingUntil(route) ?? fallback);
	return Math.max(fallback, ...ends);
}

describe("c-member-tests rows: review round 3 of the member (7f9a840a)", () => {
	it("round 3, finding 1 (an extension's setModel loses the return target and saves the fallback as the default): after a host failure and an extension's record, the session asks for its own model, saves it as the default, and returns to it", async () => {
		const dir = TempDir.createSync("@pi-model-route-rows-r3f1-");
		rows.onCleanup(() => dir.removeSync());
		const settings = {
			"retry.maxRetries": 0,
			"retry.modelFallback": true,
			"retry.fallbackChains": { [SOL_ROUTE]: [OPUS_ROUTE, SONNET_ROUTE] },
		};
		const answer = (model: Model, attempt: number) =>
			routeOf(model) === SOL_ROUTE && attempt === 1
				? OVERLOADED
				: routeOf(model) === OPUS_ROUTE
					? { content: [FILTERED] }
					: OK;
		const filter = filterRecorder();
		const { live, requests, sessionManager } = await rows.start(
			{
				model: rows.sol,
				sessionManager: SessionManager.create(dir.path(), dir.path()),
				extensions: [filter.extension],
			},
			settings,
			answer,
		);

		await turn(live, "Fail on Sol, then on the extension's filter");
		const record = await filter.handled();
		await turn(live, "After the extension's record");

		expect({ routes: routesOf(requests), recorded: record.route, error: record.error }).toEqual({
			routes: [SOL_ROUTE, OPUS_ROUTE, SONNET_ROUTE],
			recorded: OPUS_ROUTE,
			error: undefined,
		});
		expect(record.untilMs).toBeGreaterThan(Date.now());
		expect(sessionManager.buildSessionContext().models.default).toBe(SOL_ROUTE);
		expect(requestedOf(live) && routeOf(requestedOf(live)!)).toBe(SOL_ROUTE);

		clockAt(latestCooldown([SOL_ROUTE, OPUS_ROUTE], Date.now() + 10 * 60_000) + 1_000);
		requests.length = 0;
		await turn(live, "After both cooldowns");
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);

		const resumed = await rows.start({ sessionManager: await reopen(sessionManager) }, settings);
		console.log("R3.1-DIAG at-resume", JSON.stringify({ requested: requestedOf(resumed.live) && routeOf(requestedOf(resumed.live)!), model: resumed.live.model && routeOf(resumed.live.model), now: Date.now(), sol: rows.coolingUntil(SOL_ROUTE), opus: rows.coolingUntil(OPUS_ROUTE), closure: resumed.live.cyberPolicyClosure.endsAt, cooldownEntries: resumed.live.sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "model-cooldown").map(entry => entry.type === "custom" ? entry.data : undefined) }));
		expect(requestedOf(resumed.live) && routeOf(requestedOf(resumed.live)!)).toBe(SOL_ROUTE);
		await turn(resumed.live, "After the restart");
		console.log("R3.1-DIAG after", JSON.stringify({ requests: routesOf(resumed.requests), calls: resumed.calls, stops: resumed.stops, model: resumed.live.model && routeOf(resumed.live.model) }));
		expect(routesOf(resumed.requests)).toEqual([SOL_ROUTE]);
	});

	it("round 3, finding 2 (recordFallback compares no route): an extension's record of one @upstream route cools that route alone, the session serves on the other, and returns to the route it left", async () => {
		const cerebras = `${GLM}@cerebras`;
		const together = `${GLM}@together`;
		const filter = filterRecorder();
		const { live, requests } = await rows.start(
			{ modelPattern: cerebras, extensions: [filter.extension] },
			{
				"retry.modelFallback": true,
				"retry.fallbackChains": { [cerebras]: [together], [GLM]: [together] },
			},
			(model, attempt) => (routeOf(model) === cerebras && attempt === 1 ? { content: [FILTERED] } : OK),
		);
		expect(live.model && routeOf(live.model)).toBe(cerebras);

		await turn(live, "Filtered on the Cerebras route");
		const record = await filter.handled();
		await turn(live, "After the extension's record");

		expect({ routes: routesOf(requests), recorded: record.route, error: record.error }).toEqual({
			routes: [cerebras, together],
			recorded: cerebras,
			error: undefined,
		});
		expect(rows.isCooling(together)).toBe(false);
		expect(requestedOf(live) && routeOf(requestedOf(live)!)).toBe(cerebras);

		clockAt(latestCooldown([cerebras], Date.now() + 10 * 60_000) + 1_000);
		requests.length = 0;
		await turn(live, "After its cooldown");
		expect(routesOf(requests)).toEqual([cerebras]);
	});

	it("round 3, finding 3 (a model skipped at startup for a missing credential is never returned to): a list whose first model has no key serves on the second and goes back to the first once its key is there", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const { live, requests } = await rows.start({
			modelPattern: [OPUS_ROUTE, SOL_ROUTE],
			modelPatternFallbackRole: "subagent:held",
			modelPatternDefaultFallbackChain: [],
			exclusiveRetryFallbackRole: "subagent:held",
		});

		await turn(live, "The first model has no key");
		rows.authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		await turn(live, "Its key is back");

		expect(routesOf(requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
		expect(requestedOf(live) && routeOf(requestedOf(live)!)).toBe(OPUS_ROUTE);
	});

	describe("round 3, finding 4 (an explicit list remembers only its first skipped model, and the transcript saves the fallback as the default)", () => {
		async function startOnTheThird() {
			const startedAt = Date.now();
			const firstEnds = startedAt + 20 * 60_000;
			const secondEnds = startedAt + 10 * 60_000;
			rows.registry.suppressSelector(OPUS_ROUTE, firstEnds);
			rows.registry.suppressSelector(SONNET_ROUTE, secondEnds);
			const dir = TempDir.createSync("@pi-model-route-rows-r3f4-");
			rows.onCleanup(() => dir.removeSync());
			const started = await rows.start({
				modelPattern: `${OPUS_ROUTE},${SONNET_ROUTE},${SOL_ROUTE}`,
				sessionManager: SessionManager.create(dir.path(), dir.path()),
			});
			await turn(started.live, "Both earlier models are cooling");
			expect(routesOf(started.requests)).toEqual([SOL_ROUTE]);
			return { ...started, firstEnds, secondEnds };
		}

		it("the session goes back to the passed-over model whose cooldown ends first, then on to the list's first", async () => {
			const { live, requests, firstEnds, secondEnds } = await startOnTheThird();

			clockAt(secondEnds + 1_000);
			await turn(live, "After the second model's cooldown");
			clockAt(firstEnds + 1_000);
			await turn(live, "After the first model's cooldown");

			expect(routesOf(requests)).toEqual([SOL_ROUTE, SONNET_ROUTE, OPUS_ROUTE]);
		});

		it("the transcript keeps the list's first model as the default: a resume without the list asks for it and serves on it", async () => {
			const { sessionManager, firstEnds } = await startOnTheThird();
			expect(sessionManager.buildSessionContext().models.default).toBe(OPUS_ROUTE);

			clockAt(firstEnds + 1_000);
			const resumed = await rows.start({ sessionManager: await reopen(sessionManager) });
			expect(requestedOf(resumed.live) && routeOf(requestedOf(resumed.live)!)).toBe(OPUS_ROUTE);
			await turn(resumed.live, "After the restart");
			expect(routesOf(resumed.requests)).toEqual([OPUS_ROUTE]);
		});
	});

	describe("the advisor", () => {
		const A = SONNET_ROUTE;
		const B = "google/gemini-2.5-flash";
		const ADVISOR_OVERLOADED = { throw: "overloaded_error: provider returned error 503" };
		const advisorRoutes = (requests: readonly RouteRequest[]) =>
			routesOf(requests.filter(request => request.by === "advisor"));

		it("round 3, finding 5 (an advisor retries between two failing routes without end): a batch that two failing routes keep failing ends at its third failed request, even when each cooldown ends during the other's request", async () => {
			const { live, requests } = rows.session({
				model: rows.model("openai", "gpt-4o-mini"),
				chains: { advisor: [B], [B]: [A] },
				roles: { advisor: A },
				settings: { "advisor.syncBacklog": "1" },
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

			expect(advisorRoutes(requests).slice(0, 2)).toEqual([A, B]);
			expect(advisorRoutes(requests).length).toBeLessThanOrEqual(3);
			expect(live.getAdvisorStatusOverview().advisors[0]?.status).toBe("error");
		}, 30_000);

		it("round 3, finding 7 (the advisor's check before a batch ignores registry cooldowns): an advisor whose route another session cooled sends its batch to the next route of its chain", async () => {
			const { live, requests, calls } = rows.session({
				model: rows.model("openai", "gpt-4o-mini"),
				chains: { advisor: [B] },
				roles: { advisor: A },
				settings: { "advisor.syncBacklog": "1" },
				answer: () => OK,
				advisor: true,
			});
			rows.registry.suppressSelector(A, Date.now() + HOUR_MS);
			expect(live.setAdvisorEnabled(true)).toBe(true);

			await advisorBatch(live, "Review this turn");

			expect(advisorRoutes(requests)).toEqual([B]);
			expect(calls.filter(route => route === A)).toEqual([]);
		});
	});

	describe("round 3, finding 6 (the return ignores the abort and overrides a person's choice)", () => {
		/** A session back past Sol's cooldown after a failure moved it to Opus; Sol's next key read waits on `keyRead`. */
		async function pastTheCooldownWithAPendingKey(honorsAbort: boolean) {
			const session = rows.session({
				model: rows.sol,
				chains: { [SOL_ROUTE]: [OPUS_ROUTE] },
				maxRetries: 0,
				answer: (model, attempt) => (routeOf(model) === SOL_ROUTE && attempt === 1 ? OVERLOADED : OK),
			});
			await turn(session.live, "Fail on Sol");
			expect(routesOf(session.requests)).toEqual([SOL_ROUTE, OPUS_ROUTE]);
			clockAt(latestCooldown([SOL_ROUTE], Date.now() + 10 * 60_000) + 1_000);
			const pending = Promise.withResolvers<string | undefined>();
			const keyRead = Promise.withResolvers<void>();
			const getApiKey = rows.registry.getApiKey.bind(rows.registry);
			vi.spyOn(rows.registry, "getApiKey").mockImplementation((model, sessionId, options) => {
				if (routeOf(model) !== SOL_ROUTE) return getApiKey(model, sessionId, options);
				keyRead.resolve();
				const signal = options?.signal;
				if (honorsAbort && signal) {
					signal.addEventListener("abort", () => pending.reject(new DOMException("Aborted", "AbortError")), {
						once: true,
					});
				}
				return pending.promise;
			});
			rows.onCleanup(() => pending.resolve(undefined));
			session.requests.length = 0;
			return { ...session, pending, keyRead };
		}

		it("a model a person chose while the key of the session's model was read stays requested, and the next run serves on it", async () => {
			const { live, requests, pending, keyRead } = await pastTheCooldownWithAPendingKey(false);
			const sonnet = rows.model("anthropic", "claude-sonnet-4-5");

			const prompted = live.prompt("After the cooldown");
			await keyRead.promise;
			await live.setModel(sonnet);
			pending.resolve("openai-test-key");
			await prompted;
			await live.waitForIdle();
			requests.length = 0;
			await turn(live, "On the person's choice");

			expect(routesOf(requests)).toEqual([SONNET_ROUTE]);
			expect(live.model && routeOf(live.model)).toBe(SONNET_ROUTE);
			expect(requestedOf(live) && routeOf(requestedOf(live)!)).toBe(SONNET_ROUTE);
		});

		it("an abort while the key of the session's model is read ends the turn, with no request", async () => {
			const { live, requests, keyRead } = await pastTheCooldownWithAPendingKey(true);

			const prompted = live.prompt("After the cooldown").then(
				() => "settled",
				() => "settled",
			);
			await keyRead.promise;
			await live.abort();

			expect(await Promise.race([prompted, Bun.sleep(2_000).then(() => "still waiting")])).toBe("settled");
			expect(routesOf(requests)).toEqual([]);
		});
	});

	describe("round 3, finding 8 (a fail-closed quota denial loses an extension's message): an idle extension message whose every route a fail-closed usage policy refuses", () => {
		it.each([
			{ caller: "default", deliverAs: undefined },
			{ caller: "nextTurn", deliverAs: "nextTurn" },
		] as const)(
			"keeps the message in the session, sends nothing and tells its sender ($caller)",
			async ({ deliverAs }) => {
				const { live, sessionManager, requests } = rows.session({
					model: rows.sol,
					chains: { [SOL_ROUTE]: [OPUS_ROUTE] },
					settings: { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" },
					answer: () => OK,
				});
				vi.spyOn(rows.authStorage.health, "model").mockResolvedValue({
					state: "depleted",
					accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
				});

				const sent = await settle(
					live.sendCustomMessage(
						{ customType: "probe", content: "act on the probe", display: false },
						{ triggerTurn: true, ...(deliverAs && { deliverAs }) },
					),
				);
				await live.waitForIdle();

				expect(routesOf(requests)).toEqual([]);
				expect(live.messages.some(message => message.role === "custom" && message.customType === "probe")).toBe(
					true,
				);
				expect(
					sessionManager
						.getEntries()
						.some(entry => entry.type === "custom_message" && entry.customType === "probe"),
				).toBe(true);
				// The sender learns that no turn ran: `false`, or the stop that held it.
				expect(sent.value === false || stopOfError(sent.error) !== undefined).toBe(true);
			},
		);
	});

	it("round 3, finding 9 (rollback restores a note twice): a note written before a switch whose compaction cannot fit the next route is in the context and on the branch once, and the turn sends that route nothing", async () => {
		const note = "a note written while the turn waited for Claude";
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: { [SOL_ROUTE]: [OPUS_ROUTE] },
			settings: { "compaction.methodOrder": ["soft"] },
			seed: manager => seedRemoteCompaction(manager, rows.sol, 300),
			answer: model => (model.identity.class === "openai" ? CYBER_POLICY : { content: ["answered by Claude"] }),
		});
		// Claude cools briefly, so the turn waits, and an extension writes its note then.
		rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + 100);
		let written = false;
		live.subscribe(event => {
			if (event.type !== "auto_retry_start" || written) return;
			written = true;
			const timestamp = Date.now();
			live.agent.appendMessage({
				role: "custom",
				customType: "test-note",
				content: note,
				display: false,
				timestamp,
			});
			live.sessionManager.appendCustomMessageEntry("test-note", note, false, undefined, undefined, timestamp);
		});
		// No compaction can make the context fit Claude.
		vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
			throw new Error("400 invalid_request_error: prompt is too long");
		});

		await turn(live, "Go on with the proof");

		expect(written).toBe(true);
		const isNote = (message: { role: string; content?: unknown }) =>
			message.role === "custom" && message.content === note;
		expect(live.messages.filter(isNote)).toHaveLength(1);
		expect(live.sessionManager.buildSessionContext().messages.filter(isNote)).toHaveLength(1);
		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
	});

	it("round 3, finding 10 (Fast loses the turn while Standard cools): a Fireworks Fast failure waits for its Standard model's cooldown, then goes on there", async () => {
		const fast = rows.model("fireworks", "kimi-k3-fast");
		const standard = `fireworks/${fast.id.replace(/-fast$/, "")}`;
		const { live, requests } = rows.session({
			model: fast,
			maxRetries: 0,
			answer: model => (model.id === fast.id ? { stopReason: "error", errorMessage: "rate limit exceeded" } : OK),
		});
		const standardCooldownEnd = Date.now() + 200;
		rows.registry.suppressSelector(standard, standardCooldownEnd);

		await turn(live, "Fail on Fast");

		expect(routesOf(requests)).toEqual([routeOf(fast), standard]);
		expect(requests[1]!.at).toBeGreaterThanOrEqual(standardCooldownEnd);
	});

	it("round 3, finding 11 (a recorded fallback shortens a longer cooldown): an extension's record never shortens a cooldown the route already has", async () => {
		const hourLater = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, hourLater);
		const recorded: Array<number | undefined> = [];
		const recordsAShortCooldown: ExtensionFactory = pi => {
			pi.on("agent_end", (_event, ctx) => {
				const sol = ctx.models.resolve(SOL_ROUTE);
				if (!sol) return;
				recorded.push(ctx.models.recordFailure(sol, { reason: "overloaded", untilMs: Date.now() + 5 * 60_000 }));
				recorded.push(ctx.models.cooldownUntil(sol));
			});
		};
		const { live } = await rows.start({ model: rows.opus, extensions: [recordsAShortCooldown] });

		await turn(live, "Any turn");

		expect(recorded).toEqual([hourLater, hourLater]);
		expect(rows.coolingUntil(SOL_ROUTE)).toBe(hourLater);
	});
});
