/**
 * A summary's route walk goes through the session's own side-route chooser (`chooseSideRoute`, `sideRouteServes`:
 * agent-session `#sideRouteRequest`), which compares models as serving routes: the same provider and model id on
 * another API is another route. Two requests that list one selector on two APIs keep both routes as candidates, and a
 * route the walk tried leaves the model's route on another API to try.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMsg, userMsg } from "../utilities";

/** After this many summary requests the compact seam answers, so a walk that never ends fails instead of hanging. */
const WALK_GUARD = 4;

type Path = "manual" | "automatic";

describe("a summary's route walk through the session's own side-route chooser keeps each API of a model a route", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage.close();
	});

	/**
	 * A real session serving `serving`, with `available` as the registry's models: its maintenance calls the session's
	 * own `chooseSideRoute` and `sideRouteServes` for every summary route.
	 */
	function createSession(serving: Model, available: Model[]): AgentSession {
		const agent = new Agent({ initialState: { model: serving, systemPrompt: ["Test"], tools: [], messages: [] } });
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"contextPromotion.enabled": false,
				"retry.usageAwareFallback": false,
			}),
			modelRegistry,
		});
		session.subscribe(() => {});
		for (const [question, answer] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			for (const message of [userMsg(question), assistantMsg(answer)]) {
				session.agent.appendMessage(message);
				session.sessionManager.appendMessage(message);
			}
		}
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(available);
		return session;
	}

	/** Runs one summary on `path`; the automatic one is a threshold compaction after a turn that fills the window. */
	async function summarize(active: AgentSession, serving: Model, path: Path): Promise<string | undefined> {
		if (path === "manual") {
			try {
				await active.compact();
				return undefined;
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		}
		const ended = Promise.withResolvers<string | undefined>();
		active.subscribe(event => {
			if (event.type === "auto_compaction_end") ended.resolve(event.errorMessage);
		});
		const window = serving.contextWindow ?? 0;
		const turn = {
			...assistantMsg("threshold reached"),
			api: serving.api,
			provider: serving.provider,
			model: serving.id,
			usage: {
				input: window,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: window + 1,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		active.agent.emitExternalEvent({ type: "message_end", message: turn });
		active.agent.emitExternalEvent({ type: "agent_end", messages: [turn] });
		const errorMessage = await ended.promise;
		await active.waitForIdle();
		return errorMessage;
	}

	/**
	 * The compact seam: records each summary request's route and whether the walk told it another route serves
	 * (`retryRateLimits: false`, from `sideRouteServes`); `fails` answers a route with a 401.
	 */
	function spyOnSummaries(fails: (model: Model) => boolean) {
		const requests: { route: string; retryRateLimits: boolean | undefined }[] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(
			async (preparation, model, _resolver, _instructions, _signal, options) => {
				// `provider/id:api`: the route the request went to.
				const route = `${model.provider}/${model.id}:${model.api}`;
				requests.push({ route, retryRateLimits: options?.retryRateLimits });
				if (requests.length < WALK_GUARD && fails(model)) {
					throw Object.assign(new Error("401 invalid api key"), { status: 401 });
				}
				return {
					summary: `summary from ${route}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			},
		);
		return requests;
	}

	const gpt = () => {
		const model = getBundledModel("openai", "gpt-5");
		if (!model) throw new Error("Expected bundled model openai/gpt-5");
		return model as Model;
	};

	/**
	 * The session serves gpt-5 on Responses and names gpt-5 as its compaction model, which resolves to the registry's
	 * row of the selector on chat completions: the walk asks the chooser for both, the row first.
	 */
	function twoApis(): { serving: Model; row: Model } {
		const serving = { ...gpt(), compactionModel: "openai/gpt-5" } as Model;
		const row = { ...gpt(), api: "openai-completions" } as Model;
		return { serving, row };
	}

	const hasCompaction = (active: AgentSession) =>
		active.sessionManager.getEntries().some(entry => entry.type === "compaction");

	for (const path of ["manual", "automatic"] as const) {
		// agent-session `#sideRouteRequest` candidate dedup (`routes`): the requests of the row and of the serving model
		// list one selector on two APIs. The router passes over the row's route for its key alone, so the summary goes
		// to the serving route in the walk's first choice, with nothing tried yet. Deduplicating by selector alone keeps
		// the row only, and the walk ends with no route.
		it(`keeps both APIs of one selector as candidates of one choice (${path})`, async () => {
			const { serving, row } = twoApis();
			const active = createSession(serving, [row]);
			vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async model =>
				model.api === "openai-completions" ? undefined : "test-key",
			);
			const requests = spyOnSummaries(() => false);

			const errorMessage = await summarize(active, serving, path);

			expect(errorMessage).toBeUndefined();
			expect(requests.map(request => request.route)).toEqual(["openai/gpt-5:openai-responses"]);
			expect(hasCompaction(active)).toBe(true);
		});

		// agent-session `#sideRouteRequest` `excludes` (`tried`): the walk records each route it tried as a serving
		// route key. A 401 on the row's chat completions route leaves the serving model's Responses route to try.
		it(`tries the model's route on another API after a summary route fails on one API (${path})`, async () => {
			const { serving, row } = twoApis();
			const active = createSession(serving, [row]);
			const requests = spyOnSummaries(model => model.api === "openai-completions");

			const errorMessage = await summarize(active, serving, path);

			expect(errorMessage).toBeUndefined();
			expect(requests.map(request => request.route)).toEqual([
				"openai/gpt-5:openai-completions",
				"openai/gpt-5:openai-responses",
			]);
			expect(hasCompaction(active)).toBe(true);
			if (path === "automatic") {
				// `sideRouteServes` after the row was tried: the Responses route still serves, so the row's request was
				// told not to resend a rate limit; once both were tried, none is left.
				expect(requests.map(request => request.retryRateLimits)).toEqual([false, undefined]);
			}
		});

		// Same-route control for `tried`: the route that failed is passed over, so the walk ends instead of sending the
		// summary to it again. A tried key the chooser never matches would send it again until the guard answers.
		it(`does not send a summary to a route it already tried (same-route control, ${path})`, async () => {
			const serving = gpt();
			const active = createSession(serving, [serving]);
			const requests = spyOnSummaries(() => true);

			const errorMessage = await summarize(active, serving, path);

			expect(requests.map(request => request.route)).toEqual(["openai/gpt-5:openai-responses"]);
			expect(errorMessage).toContain("Compaction requires usable credentials for openai/gpt-5");
			expect(hasCompaction(active)).toBe(false);
		});
	}
});
