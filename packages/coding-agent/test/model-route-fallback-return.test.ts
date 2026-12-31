/**
 * `retry.fallbackReturn: compaction`: a session that a rate limit or an overload moved to a fallback stays there until
 * a compaction its own model reads, whatever the requested model's cooldown says, and its own model serves meanwhile
 * only when no other can.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	clockAt,
	CYBER_POLICY,
	HOUR_MS,
	OPUS_ROUTE,
	OVERLOADED,
	reply,
	routeOf,
	type RouteRequest,
	type RowSession,
	type RowSessionOptions,
	routesOf,
	settle,
	GPT_ROUTE,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const MINUTE_MS = 60_000;
/** A one-pixel PNG. */
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const SONNET_ROUTE = "anthropic/claude-sonnet-4-5";
const rows = useRouteRows({
	name: "model-route-fallback-return",
	extraYml: `  anthropic:
    modelOverrides:
      claude-sonnet-4-5:
        contextWindow: 64000
`,
});

/** The mock provider carries no HTTP status: {@link detour} puts it on each failure whose text starts with 401, 404 or 429. */
const RATE_LIMITED: MockResponse = {
	stopReason: "error",
	errorMessage: "429 rate_limit_error: This request would exceed your organization's rate limit. retry-after-ms=60000",
};
const REFUSED: MockResponse = {
	content: [],
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined the reply." },
	errorMessage: "Refusal (cyber): Classifier declined.",
};
const STAY = {
	"retry.rateLimitWalksChain": true,
	"retry.fallbackReturn": "compaction",
	"compaction.enabled": true,
	"compaction.keepRecentTokens": 1,
	"compaction.methodOrder": ["soft"],
};

/** A session whose Opus answers once, then fails once with `failure`; every other request is answered. */
function detour(failure: MockResponse, options: Partial<RowSessionOptions> = {}) {
	const session = rows.session({
		model: rows.opus,
		chains: { [OPUS_ROUTE]: [GPT_ROUTE] },
		answer: (model, attempt) => (routeOf(model) === OPUS_ROUTE && attempt === 2 ? failure : { content: ["ok"] }),
		...options,
		settings: { ...STAY, ...options.settings },
	});
	const { agent } = session.live;
	const send = agent.streamFn;
	agent.streamFn = async (...request) => {
		const stream = await send(...request);
		const push = stream.push.bind(stream);
		stream.push = event => {
			const status = /^(401|404|429) /.exec(event.type === "error" ? (event.error.errorMessage ?? "") : "")?.[1];
			if (event.type === "error" && status) event.error.errorStatus = Number(status);
			push(event);
		};
		return stream;
	};
	return session;
}

/** Whether `context` is a turn of the session's task, not a summary or handoff request, which has a system prompt of its own. */
const isTaskTurn = (context: { systemPrompt?: unknown }): boolean =>
	JSON.stringify(context.systemPrompt) === '["Test"]';

/** Moves the clock past every cooldown of `route`. */
const pastCooldown = (route: string) => clockAt((rows.coolingUntil(route) ?? Date.now()) + MINUTE_MS);

async function fallBack(live: Parameters<typeof turn>[0]): Promise<void> {
	await turn(live, "first, on Opus");
	await turn(live, "second, refused by Opus");
	pastCooldown(OPUS_ROUTE);
	expect(rows.isCooling(OPUS_ROUTE)).toBe(false);
}

describe("retry.fallbackReturn", () => {
	it("control: at the default, the first turn after the cooldown goes back to Opus", async () => {
		const { live, requests } = detour(RATE_LIMITED, { settings: { "retry.fallbackReturn": "cooldown" } });
		await fallBack(live);
		await turn(live, "third");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE, OPUS_ROUTE]);
	});

	it("compaction: later prompts stay on the fallback, and the first one after a compaction goes back", async () => {
		const { live, requests } = detour(RATE_LIMITED);
		await fallBack(live);
		await turn(live, "third");
		await turn(live, "fourth");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE, GPT_ROUTE]);
		await live.compact();
		const before = requests.length;
		await turn(live, "fifth");
		expect(routesOf(requests.slice(before))).toEqual([OPUS_ROUTE]);
	});

	it("compaction: a new rate limit after the compaction holds the session again", async () => {
		const { live, requests } = detour(RATE_LIMITED, {
			answer: (model, attempt) =>
				routeOf(model) === OPUS_ROUTE && (attempt === 2 || attempt === 3) ? RATE_LIMITED : { content: ["ok"] },
		});
		await fallBack(live);
		await live.compact();
		pastCooldown(OPUS_ROUTE);
		const before = requests.length;
		await turn(live, "third, refused by Opus again");
		pastCooldown(OPUS_ROUTE);
		await turn(live, "fourth");
		expect(routesOf(requests.slice(before))).toEqual([OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE]);
	});

	it("compaction: a run in flight does not hand its next turn back when the cooldown ends", async () => {
		const advance: AgentTool = {
			name: "advance",
			label: "Advance",
			description: "Moves the test clock",
			parameters: type({}),
			execute: async () => {
				pastCooldown(OPUS_ROUTE);
				return { content: [{ type: "text", text: "advanced" }] };
			},
		};
		const { live, requests } = detour(RATE_LIMITED, {
			tools: [advance],
			answer: (model, attempt) => {
				if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
				return attempt === 1
					? { content: [{ type: "toolCall", name: "advance", arguments: {} }] }
					: { content: ["done"] };
			},
		});
		await turn(live, "first, on Opus");
		await turn(live, "second, refused by Opus");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE]);
	});

	it.each([{ order: ["soft"] }, { order: ["handoff"] }, { order: ["remote", "handoff", "shake"] }])(
		"compaction: a run that compacts on the fallback ($order) goes back to Opus one turn later, and the summary is the fallback's",
		async ({ order }) => {
			const fetchText: AgentTool = {
				name: "fetch_text",
				label: "Fetch",
				description: "Returns a long text",
				parameters: type({}),
				execute: async () => {
					pastCooldown(OPUS_ROUTE);
					// Two results pass the threshold, and one stays under it, so a compaction that keeps the newest reduces.
					return { content: [{ type: "text", text: "lorem ipsum dolor ".repeat(1_000) }] };
				},
			};
			const { live, requests } = detour(RATE_LIMITED, {
				tools: [fetchText],
				settings: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.methodOrder": order,
					"compaction.thresholdTokens": 6_000,
				},
				answer: (model, attempt, context) => {
					if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
					// A summary or handoff request has its own system prompt and carries the transcript as text; the task's turns
					// end on the prompt or a result.
					const last = context.messages.at(-1);
					const working =
						isTaskTurn(context) &&
						(last?.role === "toolResult" || JSON.stringify(last).includes("refused by Opus"));
					return working
						? { content: [{ type: "toolCall", name: "fetch_text", arguments: {} }] }
						: { content: ["## Goal\nsummary of the work"] };
				},
			});
			await turn(live, "first, on Opus");
			await turn(live, "second, refused by Opus");
			const compactions = live.sessionManager.getBranch().filter(entry => entry.type === "compaction");
			expect(compactions.length).toBeGreaterThan(0);
			// Opus is a reader of the session's routes, so no compaction is one it cannot replay (an OpenAI native one).
			expect(compactions.filter(entry => entry.preserveData?.openaiRemoteCompaction !== undefined)).toEqual([]);
			const side = requests.filter(request => request.by === "side");
			// The first summary is the held session's; a later one is written after the release.
			expect(routesOf(side)[0]).toBe(GPT_ROUTE);
			// The run compacts after its return gate, so the fallback answers the turn that compacted.
			const turns = routesOf(requests.filter(request => request.by === "agent"));
			expect(turns).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE, OPUS_ROUTE]);
		},
	);

	it("compaction: the handoff is written by the fallback, so Opus never gets the whole context", async () => {
		const { live, requests } = detour(RATE_LIMITED);
		await fallBack(live);
		const before = requests.length;
		await settle(live.compact(undefined, { mode: "handoff" }));
		const handoff = requests.slice(before).filter(request => request.by === "side");
		expect(handoff.length).toBeGreaterThan(0);
		expect(new Set(routesOf(handoff))).toEqual(new Set([GPT_ROUTE]));
	});

	it("compaction: when the fallback fails too, Opus serves instead of nothing", async () => {
		const { live, requests } = detour(RATE_LIMITED, {
			maxRetries: 0,
			answer: (model, attempt) => {
				if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
				return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
			},
		});
		await fallBack(live);
		// The retries of a turn are that turn: a return to Opus belongs to the next one, under either setting.
		await turn(live, "third, refused by GPT");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE]);
		await turn(live, "fourth, GPT cools");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE, OPUS_ROUTE]);
	});

	it("compaction: the session does not hop to an earlier fallback whose cooldown ended", async () => {
		const { live, requests } = detour(RATE_LIMITED, {
			chains: { [OPUS_ROUTE]: [SONNET_ROUTE, GPT_ROUTE] },
			answer: (model, attempt) => {
				if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
				return routeOf(model) === SONNET_ROUTE && attempt === 1 ? RATE_LIMITED : { content: ["ok"] };
			},
		});
		await fallBack(live);
		pastCooldown(SONNET_ROUTE);
		await turn(live, "third");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, SONNET_ROUTE, GPT_ROUTE, GPT_ROUTE]);
	});

	it("compaction: a classifier refusal holds nothing", async () => {
		const { live, requests } = detour(REFUSED, { maxRetries: 0 });
		await turn(live, "first, on Opus");
		await turn(live, "second, declined by Opus");
		pastCooldown(OPUS_ROUTE);
		const before = requests.length;
		expect(routesOf(requests).at(-1)).toBe(GPT_ROUTE);
		await turn(live, "third");
		expect(routesOf(requests.slice(before))).toEqual([OPUS_ROUTE]);
	});

	it.each([
		{ label: "at the start of a prompt", refusedAt: 2, before: [GPT_ROUTE, GPT_ROUTE] },
		{ label: "inside a run, after a tool", refusedAt: 3, before: [GPT_ROUTE, GPT_ROUTE, GPT_ROUTE] },
	])(
		"with the release's settings, a cyber_policy refusal of a GPT session $label does not hold it on Claude",
		async ({ refusedAt, before }) => {
			const run = async (failure: MockResponse) => {
				const grow: AgentTool = {
					name: "grow",
					label: "Grow",
					description: "Returns more than 20,000 tokens",
					parameters: type({}),
					execute: async () => ({ content: [{ type: "text", text: "consectetur adipiscing ".repeat(9_000) }] }),
				};
				const { live, requests } = detour(failure, {
					model: rows.gpt,
					chains: { [GPT_ROUTE]: [OPUS_ROUTE] },
					settings: { "retry.fallbackReturnMaxTokens": 20_000 },
					tools: [grow],
					answer: (model, attempt) => {
						const call: MockResponse = { content: [{ type: "toolCall", name: "grow", arguments: {} }] };
						if (routeOf(model) === OPUS_ROUTE) return attempt === 1 ? call : { content: ["ok"] };
						if (attempt === refusedAt) return failure;
						return attempt === 2 ? call : { content: ["ok"] };
					},
				});
				await turn(live, "first, on GPT");
				await turn(live, "second, refused by GPT");
				pastCooldown(GPT_ROUTE);
				await turn(live, "third");
				return routesOf(requests);
			};
			// GPT cools after its refusal, so Opus serves the rest of that run; the next prompt goes back to GPT.
			expect(await run(CYBER_POLICY)).toEqual([...before, OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE]);
			// Control: the same session after a rate limit stays, so the size alone would hold it.
			expect(await run(RATE_LIMITED)).toEqual([...before, OPUS_ROUTE, OPUS_ROUTE, OPUS_ROUTE]);
		},
	);

	it("compaction: a person who picks Opus gets Opus", async () => {
		const { live, requests } = detour(RATE_LIMITED);
		await fallBack(live);
		await live.setModel(rows.opus);
		const before = requests.length;
		await turn(live, "third");
		expect(routesOf(requests.slice(before))).toEqual([OPUS_ROUTE]);
	});

	it("compaction: /clear ends the hold, and Opus gets only the cleared context", async () => {
		const { live, requests } = detour(RATE_LIMITED);
		await fallBack(live);
		await turn(live, "third");
		expect(routesOf(requests).at(-1)).toBe(GPT_ROUTE);
		expect(await live.resetSessionContext()).toBeDefined();
		const before = requests.length;
		await turn(live, "after the clear");
		expect(routesOf(requests.slice(before))).toEqual([OPUS_ROUTE]);
		expect(JSON.stringify(requests.at(-1)!.context.messages)).not.toContain("first, on Opus");
	});

	it("compaction: a session resumed over the same transcript stays on the fallback", async () => {
		const first = detour(RATE_LIMITED);
		await fallBack(first.live);
		const second = detour(RATE_LIMITED, {
			sessionManager: first.sessionManager,
			answer: () => ({ content: ["ok"] }),
		});
		await turn(second.live, "after the resume");
		expect(routesOf(second.requests)).toEqual([GPT_ROUTE]);
	});

	it("compaction: a held session resumed over the same transcript names the hold as the reason it serves on the fallback", async () => {
		const first = detour(RATE_LIMITED);
		await fallBack(first.live);
		const second = detour(RATE_LIMITED, {
			sessionManager: first.sessionManager,
			answer: () => ({ content: ["ok"] }),
		});
		const moves: Array<{ to: string; reason: string | undefined }> = [];
		second.live.subscribe(event => {
			if (event.type === "retry_fallback_applied") moves.push({ to: event.to, reason: event.reason });
		});
		await turn(second.live, "after the resume");
		expect(routesOf(second.requests)).toEqual([GPT_ROUTE]);
		expect(moves).toEqual([
			// The hold follows a failed request of Opus, so the move names it as one, as a cooling route's move does.
			{
				to: GPT_ROUTE,
				reason: `Request failed: ${OPUS_ROUTE} waits for the next compaction (retry.fallbackReturn: compaction)`,
			},
		]);
	});

	it("compaction: a failed handoff keeps the session on the fallback, with its context", async () => {
		const { live, requests } = detour(RATE_LIMITED, {
			maxRetries: 0,
			answer: (model, attempt, context) => {
				if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
				const last = JSON.stringify(context.messages.at(-1));
				return /refused by Opus|after the failure/.test(last)
					? { content: ["ok"] }
					: { stopReason: "error", errorMessage: "400 invalid_request_error: bad request" };
			},
		});
		await fallBack(live);
		await settle(live.compact(undefined, { mode: "handoff" }));
		expect(requests.at(-1)).toMatchObject({ by: "side", route: GPT_ROUTE });
		expect(live.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		const before = requests.length;
		await turn(live, "after the failure");
		expect(routesOf(requests.slice(before))).toEqual([GPT_ROUTE]);
		expect(JSON.stringify(requests.at(-1)!.context.messages)).toContain("first, on Opus");
	});

	it("compaction: a cancelled compaction keeps the session on the fallback, with its context", async () => {
		let cancel: (() => void) | undefined;
		const { live, requests } = detour(RATE_LIMITED, {
			answer: (model, attempt) => {
				// Set while the compaction runs: its summary request is the one that cancels it.
				cancel?.();
				return routeOf(model) === OPUS_ROUTE && attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
			},
		});
		await fallBack(live);
		let cancelled = 0;
		cancel = () => {
			cancelled++;
			live.abortCompaction();
		};
		const compacting = settle(live.compact());
		await compacting;
		cancel = undefined;
		expect(cancelled).toBeGreaterThan(0);
		expect(live.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		const before = requests.length;
		await turn(live, "after the cancel");
		expect(routesOf(requests.slice(before))).toEqual([GPT_ROUTE]);
		expect(JSON.stringify(requests.at(-1)!.context.messages)).toContain("first, on Opus");
	});

	it("compaction: a session that never compacts stays on the fallback for good", async () => {
		const { live, requests } = detour(RATE_LIMITED, { settings: { "retry.fallbackReturnMaxTokens": 1 } });
		await fallBack(live);
		const before = requests.length;
		for (let hour = 0; hour < 4; hour++) {
			clockAt(Date.now() + HOUR_MS);
			await turn(live, `hour ${hour}`);
		}
		expect(routesOf(requests.slice(before))).toEqual(Array(4).fill(GPT_ROUTE));
	});

	it("compaction: a context that outgrows the fallback's window is compacted there, not handed whole to Opus", async () => {
		const { live, requests } = detour(RATE_LIMITED, {
			chains: { [OPUS_ROUTE]: [SONNET_ROUTE] },
			settings: { "compaction.enabled": true, "compaction.asyncEnabled": false },
		});
		await fallBack(live);
		await turn(live, `BIG-ONE ${"lorem ipsum dolor sit ".repeat(6_500)}`);
		const before = requests.length;
		// Alone each prompt fits the 64,000 tokens of the fallback's window; together they do not.
		await turn(live, `BIG-TWO ${"consectetur adipiscing ".repeat(6_500)}`);
		const sent = requests.slice(before).map(request => ({
			route: request.route,
			whole: ["ipsum dolor sit lorem", "BIG-TWO"].every(text =>
				JSON.stringify(request.context.messages).includes(text),
			),
		}));
		expect(live.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(true);
		expect(sent[0]!.route).toBe(SONNET_ROUTE);
		expect(sent.filter(({ route, whole }) => route === OPUS_ROUTE && whole)).toEqual([]);
	});

	it("compaction: a tool result that outgrows the fallback's window inside a run is compacted there, not handed whole to Opus", async () => {
		const grow: AgentTool = {
			name: "grow",
			label: "Grow",
			description: "Returns a long text",
			parameters: type({}),
			execute: async () => {
				pastCooldown(OPUS_ROUTE);
				return { content: [{ type: "text", text: `RESULT ${"consectetur adipiscing ".repeat(14_000)}` }] };
			},
		};
		const { live, requests } = detour(RATE_LIMITED, {
			chains: { [OPUS_ROUTE]: [SONNET_ROUTE] },
			settings: { "compaction.enabled": true, "compaction.asyncEnabled": false },
			tools: [grow],
			answer: (model, attempt, context) => {
				if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
				const last = context.messages.at(-1);
				return isTaskTurn(context) && last?.role === "user" && JSON.stringify(last).includes("USE-THE-TOOL")
					? { content: [{ type: "toolCall", name: "grow", arguments: {} }] }
					: { content: ["ok"] };
			},
		});
		await fallBack(live);
		await turn(live, `BIG-ONE ${"lorem ipsum dolor sit ".repeat(6_500)}`);
		const before = requests.length;
		await turn(live, "USE-THE-TOOL");
		const toOpus = requests.slice(before).filter(({ route }) => route === OPUS_ROUTE);
		const whole = toOpus.filter(({ context }) =>
			["ipsum dolor sit lorem", "adipiscing consectetur"].every(text =>
				JSON.stringify(context.messages).includes(text),
			),
		);
		expect(whole).toEqual([]);
		expect(live.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(true);
	});

	it.each([
		// A rate limit of Opus moves the turn to GPT whether or not rate limits walk the chain.
		{
			label: "Opus refuses, rate limits do not walk the chain",
			walks: false,
			opus: [2, 3, 4],
			gpt: [],
			routes: [OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE],
			attempts: [[1, 3]],
		},
		{
			label: "Opus and GPT both refuse",
			walks: true,
			opus: [2, 3],
			gpt: [1],
			routes: [OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE],
			attempts: [
				[1, 3],
				[2, 3],
			],
		},
	] as Array<{
		label: string;
		walks: boolean;
		opus: number[];
		gpt: number[];
		routes: string[];
		attempts: number[][];
	}>)(
		"retries of a refused turn are the same under both settings: $label",
		async ({ walks, opus, gpt, routes, attempts }) => {
			const run = async (fallbackReturn: string) => {
				const { live, requests } = detour(RATE_LIMITED, {
					settings: { "retry.rateLimitWalksChain": walks, "retry.fallbackReturn": fallbackReturn },
					answer: (model, attempt) =>
						(routeOf(model) === OPUS_ROUTE ? opus : gpt).includes(attempt)
							? { ...RATE_LIMITED, errorMessage: "429 rate_limit_error: slow down. retry-after-ms=20" }
							: { content: ["ok"] },
				});
				const retries: unknown[] = [];
				live.subscribe(event => {
					if (event.type === "auto_retry_start") retries.push([event.attempt, event.maxAttempts]);
				});
				await turn(live, "first, on Opus");
				await turn(live, "second, refused by Opus");
				return { routes: routesOf(requests), retries };
			};
			const today = await run("cooldown");
			for (const route of [OPUS_ROUTE, GPT_ROUTE]) pastCooldown(route);
			expect(today).toEqual({ routes, retries: attempts });
			expect(await run("compaction")).toEqual(today);
		},
	);

	it.each([
		{ label: "within the limit and the cache's life: returns", limit: 20_000, wait: 0, want: OPUS_ROUTE },
		{ label: "over the limit: stays", limit: 1, wait: 0, want: GPT_ROUTE },
		{ label: "within the limit, the cache lapsed: stays", limit: 20_000, wait: HOUR_MS, want: GPT_ROUTE },
		{
			label: "within the limit, past the five-minute cache an API key writes: stays",
			limit: 20_000,
			wait: 5 * MINUTE_MS,
			want: GPT_ROUTE,
		},
	])("retry.fallbackReturnMaxTokens, $label", async ({ limit, wait, want }) => {
		const { live, requests } = detour(RATE_LIMITED, { settings: { "retry.fallbackReturnMaxTokens": limit } });
		await fallBack(live);
		if (wait > 0) clockAt(Date.now() + wait);
		await turn(live, "third");
		expect(routesOf(requests).at(-1)).toBe(want);
	});

	it.each([
		{ label: "a small next prompt: returns", prompt: "third", want: OPUS_ROUTE },
		{
			label: "a next prompt over the limit: stays",
			prompt: `BIG ${"lorem ipsum dolor sit ".repeat(6_000)}`,
			want: GPT_ROUTE,
		},
	])("retry.fallbackReturnMaxTokens counts the prompt about to be sent, $label", async ({ prompt, want }) => {
		const { live, requests } = detour(RATE_LIMITED, { settings: { "retry.fallbackReturnMaxTokens": 20_000 } });
		await fallBack(live);
		const before = requests.length;
		await turn(live, prompt);
		expect(routesOf(requests.slice(before))).toEqual([want]);
	});

	it("a held model whose usage is spent does not serve because of the hold", async () => {
		const run = async (fallbackReturn: string) => {
			const { live, requests } = detour(RATE_LIMITED, {
				settings: {
					"retry.fallbackReturn": fallbackReturn,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
				},
			});
			await fallBack(live);
			const resetsAt = Date.now() + 2 * HOUR_MS;
			const usage = vi.spyOn(rows.authStorage.health, "model").mockImplementation(async provider =>
				provider === "anthropic"
					? {
							state: "depleted",
							accounts: [
								{ credentialId: 1, credentialType: "oauth", state: "depleted", depletedBy: "usage", resetsAt },
							],
						}
					: { state: "healthy", accounts: [] },
			);
			// GPT cools past the retry wait: only Opus could serve, and its usage is spent.
			rows.registry.suppressSelector(GPT_ROUTE, Date.now() + HOUR_MS, { cause: "rate limit" });
			const before = requests.length;
			await settle(turn(live, "third"));
			// The next run starts from no mock and no cooldown.
			usage.mockRestore();
			rows.registry.clearSuppressedSelectors();
			return routesOf(requests.slice(before));
		};
		const today = await run("cooldown");
		expect(today).toEqual([]);
		expect(await run("compaction")).toEqual(today);
	});

	it("compaction: a move the usage check made before a turn holds nothing", async () => {
		const run = async (fallbackReturn: string) => {
			const { live, requests } = detour(RATE_LIMITED, {
				answer: () => ({ content: ["ok"] }),
				settings: {
					"retry.fallbackReturn": fallbackReturn,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
				},
			});
			const resetsAt = Date.now() + 2 * HOUR_MS;
			let spent = true;
			// A return after a usage fallback waits for a healthy read of the requested model's usage.
			const usage = vi.spyOn(rows.authStorage.health, "model").mockImplementation(async provider =>
				provider === "anthropic" && spent
					? {
							state: "depleted",
							accounts: [
								{ credentialId: 1, credentialType: "oauth", state: "depleted", depletedBy: "usage", resetsAt },
							],
						}
					: { state: "healthy", accounts: [] },
			);
			await turn(live, "first, Opus's usage is spent");
			spent = false;
			await turn(live, "second, Opus's usage recovered");
			await turn(live, "third");
			usage.mockRestore();
			return routesOf(requests);
		};
		const today = await run("cooldown");
		expect(today).toEqual([GPT_ROUTE, OPUS_ROUTE, OPUS_ROUTE]);
		expect(await run("compaction")).toEqual(today);
	});

	it.each<{ at: string; later: string; chain: string[]; want: string[] }>([
		{ at: "before a prompt", later: "a later model", chain: [GPT_ROUTE, SONNET_ROUTE], want: [SONNET_ROUTE] },
		{ at: "before a prompt", later: "no later model", chain: [GPT_ROUTE], want: [OPUS_ROUTE] },
		{ at: "before a queued message", later: "a later model", chain: [GPT_ROUTE, SONNET_ROUTE], want: [SONNET_ROUTE] },
		{ at: "before a queued message", later: "no later model", chain: [GPT_ROUTE], want: [OPUS_ROUTE] },
		{ at: "in a run", later: "a later model", chain: [GPT_ROUTE, SONNET_ROUTE], want: [GPT_ROUTE, SONNET_ROUTE] },
		{ at: "in a run", later: "no later model", chain: [GPT_ROUTE], want: [GPT_ROUTE, OPUS_ROUTE] },
	])("compaction: a held fallback that reaches its usage reserve $at gives the turn to $later", async setup => {
		let low = false;
		const usage = vi
			.spyOn(rows.authStorage.health, "model")
			.mockImplementation(async provider =>
				provider === "openai" && low
					? { state: "reserve", accounts: [{ credentialId: 1, credentialType: "oauth", state: "reserve" }] }
					: { state: "healthy", accounts: [] },
			);
		const spend: AgentTool = {
			name: "spend",
			label: "Spend",
			description: "Brings GPT to its reserve",
			parameters: type({}),
			execute: async () => {
				low = true;
				return { content: [{ type: "text", text: "spent" }] };
			},
		};
		const { live, requests } = detour(RATE_LIMITED, {
			chains: { [OPUS_ROUTE]: setup.chain },
			settings: { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "auto" },
			tools: [spend],
			answer: (model, attempt) => {
				if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
				return setup.at === "in a run" && routeOf(model) === GPT_ROUTE && attempt === 2
					? { content: [{ type: "toolCall", name: "spend", arguments: {} }] }
					: { content: ["ok"] };
			},
		});
		await fallBack(live);
		low = setup.at !== "in a run";
		const before = requests.length;
		if (setup.at === "before a queued message") {
			await live.followUp("third");
			await live.waitForIdle();
		} else await turn(live, "third");
		usage.mockRestore();
		expect(routesOf(requests.slice(before))).toEqual(setup.want);
	});

	it.each<{ label: string; prompt: string; moves: string[] }>([
		{ label: "over the limit: no move", prompt: `BIG ${"lorem ipsum dolor sit ".repeat(6_000)}`, moves: [] },
		{ label: "within the limit: one return", prompt: "third", moves: [OPUS_ROUTE] },
	])(
		"retry.fallbackReturnMaxTokens: a prompt moves a held session at most once, $label",
		async ({ prompt, moves }) => {
			const { live, sessionManager } = detour(RATE_LIMITED, {
				settings: { "retry.fallbackReturnMaxTokens": 20_000 },
			});
			await fallBack(live);
			const before = sessionManager.getBranch().length;
			await turn(live, prompt);
			const changes = sessionManager.getBranch().slice(before);
			expect(changes.flatMap(entry => (entry.type === "model_change" ? [entry.model] : []))).toEqual(moves);
		},
	);

	it("under usage-aware fallback with fail-closed, a fallback at its reserve hands the turn back as without the hold", async () => {
		const run = async (fallbackReturn: string) => {
			const { live, requests } = detour(RATE_LIMITED, {
				settings: {
					"retry.fallbackReturn": fallbackReturn,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
				},
			});
			await fallBack(live);
			// Both routes healthy for one turn, then GPT, the fallback, reaches its reserve.
			await turn(live, "third, both routes healthy");
			const third = routesOf(requests).at(-1);
			const usage = vi.spyOn(rows.authStorage.health, "model").mockImplementation(async provider =>
				provider === "openai"
					? {
							state: "reserve",
							accounts: [
								{
									credentialId: 1,
									credentialType: "oauth",
									selected: true,
									state: "reserve",
									remainingFraction: 0.02,
								},
							],
						}
					: { state: "healthy", accounts: [] },
			);
			const before = requests.length;
			await settle(turn(live, "fourth, GPT at its reserve"));
			// The next run starts from no mock and no cooldown.
			usage.mockRestore();
			rows.registry.clearSuppressedSelectors();
			return { third, fourth: routesOf(requests.slice(before)) };
		};
		const today = await run("cooldown");
		expect(today).toEqual({ third: OPUS_ROUTE, fourth: [OPUS_ROUTE] });
		expect(await run("compaction")).toEqual(today);
	});

	it.each([
		{
			label: "a 401",
			failure: { stopReason: "error", errorMessage: "401 authentication_error: invalid x-api-key" },
			cause: "failed request",
			want: OPUS_ROUTE,
		},
		{
			label: "a 404",
			failure: { stopReason: "error", errorMessage: "404 not_found_error: model: claude-opus-5-5" },
			cause: "failed request",
			want: OPUS_ROUTE,
		},
		// The cooldown records the kind of failure; the failed reply's whole text decides whether it holds.
		{ label: "control: a 429", failure: RATE_LIMITED, cause: "rate limit", want: GPT_ROUTE },
		// Anthropic's own body. The parser reads "your account's rate limit" as a spent quota, and the cooldown records a
		// usage limit; it is a rate limit, and it holds.
		{
			label: "Anthropic's full rate_limit_error body",
			failure: {
				stopReason: "error",
				errorMessage:
					'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
			},
			cause: "usage limit",
			want: GPT_ROUTE,
		},
		{
			label: "an organization's per-minute rate limit",
			failure: {
				stopReason: "error",
				errorMessage:
					'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization\'s (7b3c21e4-6a1f-4e0b-9c8d-2f5a6e7d8c90) rate limit of 10,000,000 input tokens per minute. Please try again later."}}',
			},
			cause: "rate limit",
			want: GPT_ROUTE,
		},
		{
			label: "an organization's per-minute rate limit a LiteLLM proxy wraps",
			failure: {
				stopReason: "error",
				errorMessage:
					'429 {"error":{"message":"litellm.RateLimitError: AnthropicException - {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"rate_limit_error\\",\\"message\\":\\"This request would exceed your organization\'s (7b3c21e4-6a1f-4e0b-9c8d-2f5a6e7d8c90) rate limit of 10,000,000 input tokens per minute.\\"}}","type":"throttling_error","param":null,"code":"429"}}',
			},
			cause: "rate limit",
			want: GPT_ROUTE,
		},
		// A rate_limit_error that names a spend limit, credits or a plan is spent, not rate-limited: it holds nothing.
		{
			label: "a rate_limit_error naming a spend limit",
			failure: {
				stopReason: "error",
				errorMessage:
					'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization\'s monthly spend limit. Raise it in the Console."}}',
			},
			cause: "usage limit",
			want: OPUS_ROUTE,
		},
		{
			label: "a rate_limit_error naming credits",
			failure: {
				stopReason: "error",
				errorMessage:
					'429 {"type":"error","error":{"type":"rate_limit_error","message":"Usage credits are required to keep using this model. Buy credits to continue."}}',
			},
			cause: "usage limit",
			want: OPUS_ROUTE,
		},
		{
			label: "a rate_limit_error naming a plan",
			failure: {
				stopReason: "error",
				errorMessage:
					'429 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your plan\'s usage limit. It resets at 18:00 UTC."}}',
			},
			cause: "usage limit",
			want: OPUS_ROUTE,
		},
	] as Array<{ label: string; failure: MockResponse; cause: string; want: string }>)(
		"compaction: after $label of Opus, the turn after the cooldown goes to $want",
		async ({ failure, cause, want }) => {
			const { live, requests } = detour(failure, { maxRetries: 0 });
			await turn(live, "first, on Opus");
			await turn(live, "second, failed by Opus");
			expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE]);
			const recorded = live.sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "custom" && entry.customType === "model-cooldown"
						? [entry.data as { route: string; cause?: string }]
						: [],
				)
				.filter(data => data.route === OPUS_ROUTE);
			expect(recorded.at(-1)?.cause).toBe(cause);
			pastCooldown(OPUS_ROUTE);
			const before = requests.length;
			await turn(live, "third");
			expect(routesOf(requests.slice(before))).toEqual([want]);
		},
	);

	it.each([
		{ fallbackReturn: "cooldown", want: OPUS_ROUTE },
		{ fallbackReturn: "compaction", want: GPT_ROUTE },
	])(
		"$fallbackReturn: after another session's rate limit of Opus moved the session, the turn after the cooldown goes to $want",
		async ({ fallbackReturn, want }) => {
			const { live, requests } = detour(RATE_LIMITED, {
				settings: { "retry.fallbackReturn": fallbackReturn },
				answer: () => ({ content: ["ok"] }),
			});
			await turn(live, "first, on Opus");
			rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + MINUTE_MS, { cause: "rate limit" });
			await turn(live, "second, while another session's cooldown holds Opus");
			const local = live.sessionManager
				.getBranch()
				.filter(entry => entry.type === "custom" && entry.customType === "model-cooldown");
			expect(local).toEqual([]);
			pastCooldown(OPUS_ROUTE);
			await turn(live, "third");
			expect(routesOf(requests)).toEqual([OPUS_ROUTE, GPT_ROUTE, want]);
		},
	);

	it.each([
		{ fallbackReturn: "cooldown", want: OPUS_ROUTE },
		{ fallbackReturn: "compaction", want: GPT_ROUTE },
	])(
		"$fallbackReturn: a model the effort cap passed over on the way to the fallback does not hide why the session left Opus ($want)",
		async ({ fallbackReturn, want }) => {
			// The move to GPT records its own cause (Opus cooling), then one entry for the capped model it passed over.
			const capped = "openrouter/deepseek/deepseek-v4-pro";
			const { live, requests } = detour(RATE_LIMITED, {
				chains: { [OPUS_ROUTE]: [capped, GPT_ROUTE] },
				settings: { "retry.fallbackReturn": fallbackReturn },
				answer: () => ({ content: ["ok"] }),
				extra: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
			});
			await turn(live, "first, on Opus");
			rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + MINUTE_MS, { cause: "rate limit" });
			await turn(live, "second, while another session's cooldown holds Opus");
			const moves = live.sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "model_change" && entry.resolvedModelIsFallback === true ? [entry.fallback?.trigger] : [],
				);
			expect(moves).toEqual(["request-error", "effort-cap"]);
			pastCooldown(OPUS_ROUTE);
			await turn(live, "third");
			expect(routesOf(requests)).toEqual([OPUS_ROUTE, GPT_ROUTE, want]);
		},
	);

	it.each([
		{ label: "a prewalk restore of Opus keeps the hold", role: "prewalk", route: OPUS_ROUTE, want: GPT_ROUTE },
		{
			label: "a prewalk switch to a third model keeps the hold",
			role: "prewalk",
			route: SONNET_ROUTE,
			want: GPT_ROUTE,
		},
		{
			label: "a context promotion to a third model keeps the hold",
			role: "fallback",
			route: SONNET_ROUTE,
			want: GPT_ROUTE,
		},
		{
			label: "control: a person's temporary pick of Opus ends it",
			role: "temporary",
			route: OPUS_ROUTE,
			want: OPUS_ROUTE,
		},
	])("compaction: $label", async ({ role, route, want }) => {
		const { live, requests } = detour(RATE_LIMITED);
		await fallBack(live);
		live.sessionManager.appendModelChange(route, role);
		const before = requests.length;
		await turn(live, "third");
		expect(routesOf(requests.slice(before))).toEqual([want]);
	});

	it("compaction: with no cooldown of its own, a prewalk restore of Opus keeps the hold another session's rate limit made", async () => {
		const { live, requests } = detour(RATE_LIMITED, { answer: () => ({ content: ["ok"] }) });
		await turn(live, "first, on Opus");
		rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + MINUTE_MS, { cause: "rate limit" });
		await turn(live, "second, while another session's cooldown holds Opus");
		live.sessionManager.appendModelChange(OPUS_ROUTE, "prewalk");
		pastCooldown(OPUS_ROUTE);
		await turn(live, "third");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE]);
	});

	it("compaction: replies of the model an automatic switch chose are no fallback's, so they hold nothing", async () => {
		const { live, requests } = detour(RATE_LIMITED);
		await fallBack(live);
		live.sessionManager.appendModelChange(GPT_ROUTE, "prewalk");
		const before = requests.length;
		await turn(live, "third, the first reply after the switch");
		await turn(live, "fourth");
		expect(routesOf(requests.slice(before))).toEqual([GPT_ROUTE, OPUS_ROUTE]);
	});

	it.each([
		{ enabled: true, want: GPT_ROUTE },
		{ enabled: false, want: OPUS_ROUTE },
	])(
		"compaction: with compaction.enabled $enabled, the turn after the cooldown goes to $want",
		async ({ enabled, want }) => {
			const { live, requests } = detour(RATE_LIMITED, { settings: { "compaction.enabled": enabled } });
			await fallBack(live);
			const before = requests.length;
			await turn(live, "third");
			expect(routesOf(requests.slice(before))).toEqual([want]);
		},
	);

	it("compaction: an OpenAI native compaction Opus cannot read keeps the hold, and the next compaction Opus reads ends it", async () => {
		const { live, requests, sessionManager } = detour(RATE_LIMITED);
		await fallBack(live);
		const item = { type: "compaction", encrypted_content: "opaque-native-state" };
		sessionManager.appendCompaction(
			"Remote compaction preserved provider-native history for this session.",
			"Remote compaction",
			sessionManager.getBranch().at(-1)!.id,
			400,
			{
				method: "remote",
				preserveData: {
					openaiRemoteCompaction: { provider: "openai", replacementHistory: [item], compactionItem: item },
				},
			},
		);
		let before = requests.length;
		await turn(live, "third, after the native compaction");
		expect(routesOf(requests.slice(before))).toEqual([GPT_ROUTE]);
		await live.compact();
		before = requests.length;
		await turn(live, "fourth, after a compaction Opus reads");
		expect(routesOf(requests.slice(before))).toEqual([OPUS_ROUTE]);
	});

	it("a rate limit on the fallback is retried on the same route after the same wait under both settings", async () => {
		const run = async (fallbackReturn: string) => {
			let opusSpent = false;
			// Sonnet, the last fallback, cannot take the context once Opus is spent: the walk must choose Opus or a retry.
			const fit = vi
				.spyOn(SessionMaintenance.prototype, "contextFitsModel")
				.mockImplementation(model => !opusSpent || routeOf(model) !== SONNET_ROUTE);
			const usage = vi.spyOn(rows.authStorage.health, "model").mockImplementation(async (_provider, options) =>
				opusSpent && options.modelId === rows.opus.id
					? {
							state: "depleted",
							accounts: [
								{
									credentialId: 1,
									credentialType: "oauth",
									state: "depleted",
									depletedBy: "usage",
									resetsAt: Date.now() + HOUR_MS,
								},
							],
						}
					: { state: "healthy", accounts: [] },
			);
			const { live, requests } = detour(RATE_LIMITED, {
				chains: { [OPUS_ROUTE]: [GPT_ROUTE, SONNET_ROUTE] },
				settings: {
					"retry.fallbackReturn": fallbackReturn,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.maxDelayMs": 2_000,
					"compaction.asyncEnabled": false,
					"compaction.thresholdTokens": 500_000,
					"compaction.midTurnEnabled": false,
				},
				answer: (model, attempt, context) => {
					if (routeOf(model) === OPUS_ROUTE && attempt === 2) return RATE_LIMITED;
					if (
						routeOf(model) === GPT_ROUTE &&
						attempt === 3 &&
						JSON.stringify(context.messages.at(-1)).includes("rate-limited on GPT")
					) {
						rows.registry.clearSuppressedSelectors();
						opusSpent = true;
						return { ...RATE_LIMITED, errorMessage: "429 rate limit. retry-after-ms=250" };
					}
					return { content: ["ok"] };
				},
			});
			const retries: Array<{ attempt: number; delayMs: number }> = [];
			live.subscribe(event => {
				if (event.type === "auto_retry_start") retries.push({ attempt: event.attempt, delayMs: event.delayMs });
			});
			await turn(live, "first, on Opus");
			await turn(live, "second, refused by Opus");
			await turn(live, "third, on GPT");
			expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE]);
			retries.length = 0;
			const before = requests.length;
			await settle(turn(live, "fourth, rate-limited on GPT"));
			// The next run starts from no mock and no cooldown.
			fit.mockRestore();
			usage.mockRestore();
			rows.registry.clearSuppressedSelectors();
			expect(opusSpent).toBe(true);
			return { retries, routes: routesOf(requests.slice(before)) };
		};
		const today = await run("cooldown");
		expect(today).toEqual({ retries: [{ attempt: 1, delayMs: 250 }], routes: [GPT_ROUTE, GPT_ROUTE] });
		expect(await run("compaction")).toEqual(today);
	});

	it("a failed call of the fallback, after Opus's cooldown ended, is retried on the same route after the same wait under both settings", async () => {
		const run = async (fallbackReturn: string) => {
			const { live, requests } = detour(RATE_LIMITED, {
				chains: { [OPUS_ROUTE]: [GPT_ROUTE, SONNET_ROUTE] },
				settings: { "retry.fallbackReturn": fallbackReturn },
				answer: (model, attempt) => {
					if (routeOf(model) === OPUS_ROUTE && attempt === 2) return RATE_LIMITED;
					if (routeOf(model) === GPT_ROUTE && attempt === 2) {
						// Opus's cooldown ends while GPT's request runs, and that request fails.
						pastCooldown(OPUS_ROUTE);
						return OVERLOADED;
					}
					return { content: ["ok"] };
				},
			});
			const retries: Array<{ attempt: number; delayMs: number }> = [];
			live.subscribe(event => {
				if (event.type === "auto_retry_start") retries.push({ attempt: event.attempt, delayMs: event.delayMs });
			});
			await turn(live, "first, on Opus");
			await turn(live, "second, refused by Opus");
			// Opus still cools, so the third prompt goes to GPT under both settings.
			expect(rows.isCooling(OPUS_ROUTE)).toBe(true);
			retries.length = 0;
			const before = requests.length;
			await settle(turn(live, "third, GPT fails after Opus's cooldown ended"));
			// The next run starts from no cooldown.
			rows.registry.clearSuppressedSelectors();
			return { retries, routes: routesOf(requests.slice(before)) };
		};
		const today = await run("cooldown");
		// The retries of a turn are that turn: the return to Opus belongs to the next one, so the retry walks on.
		expect(today.routes).toEqual([GPT_ROUTE, SONNET_ROUTE]);
		expect(await run("compaction")).toEqual(today);
	});

	it("a malformed function call of the fallback, after Opus's cooldown ended, is retried on the same route under both settings", async () => {
		const run = async (fallbackReturn: string) => {
			const { live, requests } = detour(RATE_LIMITED, {
				settings: { "retry.fallbackReturn": fallbackReturn },
				answer: (model, attempt) => {
					if (routeOf(model) === OPUS_ROUTE && attempt === 2) return RATE_LIMITED;
					if (routeOf(model) === GPT_ROUTE && attempt === 2) {
						// Opus's cooldown ends while GPT's request runs, and GPT answers with a malformed function call
						// after committed text, which is not replayed: the turn continues with a corrective reminder.
						pastCooldown(OPUS_ROUTE);
						return {
							content: ["Let me run the tool."],
							stopReason: "error",
							errorMessage: "Generation failed with finish reason: MALFORMED_FUNCTION_CALL",
						};
					}
					return { content: ["ok"] };
				},
			});
			await turn(live, "first, on Opus");
			await turn(live, "second, refused by Opus");
			expect(rows.isCooling(OPUS_ROUTE)).toBe(true);
			const before = requests.length;
			await settle(turn(live, "third, GPT's call is malformed"));
			rows.registry.clearSuppressedSelectors();
			return routesOf(requests.slice(before));
		};
		const today = await run("cooldown");
		expect(today).toEqual([GPT_ROUTE, OPUS_ROUTE]);
		expect(await run("compaction")).toEqual(today);
	});

	it("an empty length stop of the fallback, after Opus's cooldown ended, is resent on the same route under both settings", async () => {
		const run = async (fallbackReturn: string) => {
			const { live, requests } = detour(RATE_LIMITED, {
				settings: { "retry.fallbackReturn": fallbackReturn },
				answer: (model, attempt) => {
					if (routeOf(model) === OPUS_ROUTE && attempt === 2) return RATE_LIMITED;
					if (routeOf(model) === GPT_ROUTE && attempt === 2) {
						// Opus's cooldown ends while GPT's request runs, and GPT stops at its output cap with nothing
						// delivered: the turn is dropped and sent again.
						pastCooldown(OPUS_ROUTE);
						return { content: [], stopReason: "length" };
					}
					return { content: ["ok"] };
				},
			});
			await turn(live, "first, on Opus");
			await turn(live, "second, refused by Opus");
			expect(rows.isCooling(OPUS_ROUTE)).toBe(true);
			const before = requests.length;
			await settle(turn(live, "third, GPT stops at its cap"));
			rows.registry.clearSuppressedSelectors();
			return routesOf(requests.slice(before));
		};
		const today = await run("cooldown");
		expect(today).toEqual([GPT_ROUTE, OPUS_ROUTE]);
		expect(await run("compaction")).toEqual(today);
	});

	it("/retry of a failed call of the fallback, after Opus's cooldown ended, goes to the same route under both settings", async () => {
		const run = async (fallbackReturn: string) => {
			const { live, requests } = detour(RATE_LIMITED, {
				settings: { "retry.fallbackReturn": fallbackReturn, "retry.enabled": false },
				answer: (model, attempt) => {
					if (routeOf(model) === GPT_ROUTE && attempt === 2) {
						// Opus's cooldown ends while GPT's request runs, and that request fails; nothing retries it.
						pastCooldown(OPUS_ROUTE);
						return OVERLOADED;
					}
					return { content: ["ok"] };
				},
			});
			await turn(live, "first, on Opus");
			// Another session's rate limit of Opus moves this one to GPT.
			rows.registry.suppressSelector(OPUS_ROUTE, Date.now() + MINUTE_MS, { cause: "rate limit" });
			await turn(live, "second, on GPT");
			await settle(turn(live, "third, GPT fails"));
			const before = requests.length;
			expect(await live.retry()).toBe(true);
			await live.waitForIdle();
			rows.registry.clearSuppressedSelectors();
			return { before: routesOf(requests.slice(0, before)), retried: routesOf(requests.slice(before)) };
		};
		const today = await run("cooldown");
		expect(today).toEqual({ before: [OPUS_ROUTE, GPT_ROUTE, GPT_ROUTE], retried: [OPUS_ROUTE] });
		expect(await run("compaction")).toEqual(today);
	});

	it("a summary request that fails on the fallback, after Opus's cooldown ended, is retried on the same route under both settings", async () => {
		const run = async (fallbackReturn: string) => {
			const { live, requests } = detour(RATE_LIMITED, {
				chains: { [OPUS_ROUTE]: [GPT_ROUTE, SONNET_ROUTE] },
				settings: { "retry.fallbackReturn": fallbackReturn },
				answer: (model, attempt, context) => {
					if (routeOf(model) === OPUS_ROUTE && attempt === 2) return RATE_LIMITED;
					if (routeOf(model) === GPT_ROUTE && JSON.stringify(context).includes("SUMMARIZE-FOR-RETRY")) {
						// Opus's cooldown ends while the summary request runs on GPT, and that request fails.
						pastCooldown(OPUS_ROUTE);
						return { stopReason: "error", errorMessage: "401 authentication_error: invalid x-api-key" };
					}
					return { content: ["ok"] };
				},
			});
			await turn(live, "first, on Opus");
			await turn(live, "second, refused by Opus");
			expect(rows.isCooling(OPUS_ROUTE)).toBe(true);
			const before = requests.length;
			await live.compact("SUMMARIZE-FOR-RETRY");
			rows.registry.clearSuppressedSelectors();
			return requests.slice(before).map(request => [request.route, request.by]);
		};
		const today = await run("cooldown");
		expect(today[0]).toEqual([GPT_ROUTE, "side"]);
		expect(today.at(-1)).toEqual([OPUS_ROUTE, "side"]);
		expect(await run("compaction")).toEqual(today);
	});

	it("compaction: a switch restored before a new rate limit does not end the hold that rate limit made", async () => {
		const { live, requests, sessionManager } = detour(RATE_LIMITED);
		await turn(live, "first, on Opus");
		sessionManager.appendModelChange(GPT_ROUTE, "prewalk");
		sessionManager.appendModelChange(OPUS_ROUTE, "prewalk");
		await turn(live, "second, refused by Opus");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE]);
		pastCooldown(OPUS_ROUTE);
		const before = requests.length;
		await turn(live, "third");
		expect(routesOf(requests.slice(before))).toEqual([GPT_ROUTE]);
	});

	/** An Anthropic rate_limit_error with `message`, as a LiteLLM proxy wraps it. */
	const wrapped = (message: string): MockResponse => ({
		stopReason: "error",
		errorMessage: `429 ${JSON.stringify({
			error: {
				message: `litellm.RateLimitError: AnthropicException - ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message } })}`,
				type: "throttling_error",
				param: null,
				code: "429",
			},
		})}`,
	});

	it.each([
		{ label: "credits", message: "Your organization has run out of credits.", want: OPUS_ROUTE },
		{
			label: "a spend limit",
			message: "This request would exceed your organization's monthly spend limit. Raise it in the Console.",
			want: OPUS_ROUTE,
		},
		{
			label: "control: a per-minute rate limit",
			message: "This request would exceed your organization's rate limit of 10,000,000 input tokens per minute.",
			want: GPT_ROUTE,
		},
	])(
		"compaction: a wrapped rate_limit_error naming $label, which the cooldown's record does not keep, sends the turn after the cooldown to $want",
		async ({ message, want }) => {
			const { live, requests } = detour(wrapped(message));
			await fallBack(live);
			const cause = live.sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "custom" && entry.customType === "model-cooldown"
						? [(entry.data as { cause?: string }).cause]
						: [],
				)
				.at(-1);
			// The record keeps the kind of failure, not the words that decide: the failed reply's text decides.
			expect(["usage limit", "rate limit"]).toContain(cause ?? "");
			expect(cause).not.toMatch(/spend|credit|per minute/);
			const before = requests.length;
			await turn(live, "third");
			expect(routesOf(requests.slice(before))).toEqual([want]);
		},
	);

	it.each([
		{ label: "a small one: returns", content: "small extension context", want: OPUS_ROUTE },
		{
			label: "one over the limit: stays",
			content: `EXTENSION-CONTEXT ${"lorem ipsum dolor sit ".repeat(6_000)}`,
			want: GPT_ROUTE,
		},
	])(
		"retry.fallbackReturnMaxTokens counts an extension's message sent with the conversation, $label",
		async ({ content, want }) => {
			const { live, requests } = detour(RATE_LIMITED, { settings: { "retry.fallbackReturnMaxTokens": 20_000 } });
			await fallBack(live);
			await live.sendCustomMessage({ customType: "fallback-return-context", content, display: false });
			expect(live.sessionManager.getBranch().at(-1)).toMatchObject({ type: "custom_message" });
			const before = requests.length;
			await turn(live, "third");
			const sent = requests.slice(before);
			expect(JSON.stringify(sent[0]?.context.messages)).toContain(content.slice(0, 17));
			expect(routesOf(sent)).toEqual([want]);
		},
	);

	it.each([
		{ label: "a small one: returns", summary: "small branch summary", want: OPUS_ROUTE },
		{
			label: "one over the limit: stays",
			// Text that does not repeat: a summary stream that loops is retried as a stall.
			summary: `BRANCH-SUMMARY ${Array.from({ length: 8_000 }, (_, index) => `fact ${index}`).reduce((text, fact) => `${text}, ${fact}`)}`,
			want: GPT_ROUTE,
		},
	])(
		"retry.fallbackReturnMaxTokens counts a branch summary sent with the conversation, $label",
		async ({ summary, want }) => {
			const { live, requests } = detour(RATE_LIMITED, {
				settings: { "retry.fallbackReturnMaxTokens": 20_000 },
				answer: (model, attempt, context) => {
					if (routeOf(model) === OPUS_ROUTE && attempt === 2) return RATE_LIMITED;
					if (JSON.stringify(context).includes("SUMMARIZE-THE-BRANCH")) return { content: [summary] };
					return { content: ["ok"] };
				},
			});
			await fallBack(live);
			const fallbackReply = live.sessionManager
				.getBranch()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant")!;
			expect(fallbackReply).toMatchObject({ message: { provider: "openai", stopReason: "stop" } });
			// Over the limit, so the session stays on GPT; then the person goes back and leaves a summary of the branch.
			await turn(live, `third ${"lorem ipsum dolor sit ".repeat(6_000)}`);
			expect(routesOf(requests).at(-1)).toBe(GPT_ROUTE);
			const moved = await live.navigateTree(fallbackReply.id, {
				summarize: true,
				customInstructions: "SUMMARIZE-THE-BRANCH",
			});
			expect(moved.cancelled).toBe(false);
			expect(live.sessionManager.getBranch().at(-1)).toMatchObject({ type: "branch_summary" });
			const before = requests.length;
			await turn(live, "fourth");
			const sent = requests.slice(before);
			expect(JSON.stringify(sent[0]?.context.messages)).toContain(summary.slice(0, 14));
			expect(routesOf(sent)).toEqual([want]);
		},
	);

	/** Settings under which Opus's last prompt stays cached and the next turn may return early. */
	const CACHED = {
		"retry.fallbackReturnMaxTokens": 20_000,
		"compaction.thresholdTokens": 400_000,
		"compaction.modelThresholdsEnabled": false,
	};
	/** History Opus reads before its last answer: a large tool result, which an elide shake drops. */
	const seedCachedToolResult = (manager: SessionManager): void => {
		const at = Date.now() - 30_000;
		manager.appendMessage({ role: "user", content: "run the tool", timestamp: at });
		manager.appendMessage({
			...reply(rows.opus, "working", 0),
			stopReason: "toolUse",
			timestamp: at + 1,
			content: [{ type: "toolCall", id: "call_cached", name: "bash", arguments: { command: "ls" } }],
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call_cached",
			toolName: "bash",
			content: [{ type: "text", text: `OLD-CACHED-BLOCK ${"very old text ".repeat(5_500)}` }],
			isError: false,
			timestamp: at + 2,
		});
	};
	/** Opus answers over the cached history, then a rate limit moves the session to GPT, and Opus's cooldown ends. */
	async function fallBackOverCachedHistory(live: Parameters<typeof turn>[0], requests: readonly RouteRequest[]) {
		await turn(live, "first, on Opus over the cached history");
		expect(JSON.stringify(requests[0]!.context.messages)).toContain("OLD-CACHED-BLOCK");
		// A long prompt after the cached block: the shake elides the block, not the recent turns.
		await turn(live, `second, refused by Opus ${"tail ".repeat(4_000)}`);
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE]);
		pastCooldown(OPUS_ROUTE);
	}

	it.each([
		{ label: "control: unchanged, returns", shake: false, want: OPUS_ROUTE },
		{ label: "rewritten by a shake: stays", shake: true, want: GPT_ROUTE },
	])("retry.fallbackReturnMaxTokens, the history Opus cached $label", async ({ shake, want }) => {
		const { live, requests } = detour(RATE_LIMITED, { settings: CACHED, seed: seedCachedToolResult });
		await fallBackOverCachedHistory(live, requests);
		if (shake) {
			expect((await live.shake("elide")).toolResultsDropped).toBe(1);
			expect(live.sessionManager.getBranchView().some(entry => entry.type === "compaction")).toBe(false);
		}
		const before = requests.length;
		await turn(live, "third");
		expect(JSON.stringify(requests[before]!.context.messages).includes("OLD-CACHED-BLOCK")).toBe(!shake);
		expect(routesOf(requests.slice(before))).toEqual([want]);
	});

	it.each([
		{ label: "control: unchanged, returns", shake: false, want: OPUS_ROUTE },
		{ label: "rewritten by a shake before the restart: stays", shake: true, want: GPT_ROUTE },
	])(
		"retry.fallbackReturnMaxTokens, a resumed session whose history Opus cached was $label",
		async ({ shake, want }) => {
			const first = detour(RATE_LIMITED, { settings: CACHED, seed: seedCachedToolResult });
			await fallBackOverCachedHistory(first.live, first.requests);
			if (shake) expect((await first.live.shake("elide")).toolResultsDropped).toBe(1);
			// A new process over the same transcript: only what the transcript records shows the rewrite.
			const second = detour(RATE_LIMITED, {
				sessionManager: first.sessionManager,
				settings: CACHED,
				answer: () => ({ content: ["ok"] }),
			});
			await turn(second.live, "third");
			expect(routesOf(second.requests)).toEqual([want]);
		},
	);

	it.each([
		{ label: "control: unchanged, returns", drop: false, want: OPUS_ROUTE },
		{ label: "its images dropped: stays", drop: true, want: GPT_ROUTE },
	])("retry.fallbackReturnMaxTokens, the history Opus cached with $label", async ({ drop, want }) => {
		const { live, requests } = detour(RATE_LIMITED, {
			settings: CACHED,
			seed(manager) {
				manager.appendMessage({
					role: "user",
					content: [
						{ type: "text", text: "look at this" },
						{ type: "image", data: PIXEL_PNG, mimeType: "image/png" },
					],
					timestamp: Date.now() - 30_000,
				});
			},
		});
		await turn(live, "first, on Opus over the image");
		await turn(live, "second, refused by Opus");
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE]);
		pastCooldown(OPUS_ROUTE);
		// An image drop rewrites the message in place and stamps nothing on it.
		if (drop) expect((await live.dropImages()).removed).toBe(1);
		const before = requests.length;
		await turn(live, "third");
		expect(routesOf(requests.slice(before))).toEqual([want]);
	});

	const FABLE_ROUTE = "anthropic/claude-fable-5-2";
	/** The production shape: only Opus has a chain, no fallback has one of its own. */
	const PRODUCTION = {
		chains: { [OPUS_ROUTE]: [FABLE_ROUTE, GPT_ROUTE, SONNET_ROUTE] },
		settings: {
			"retry.fallbackReturnMaxTokens": 0,
			"retry.maxDelayMs": 300,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["remote", "handoff", "shake"],
		},
	};
	const failure = (errorMessage: string): MockResponse => ({ stopReason: "error", errorMessage });
	const anthropicError = (status: number, kind: string, message: string) =>
		failure(`${status} ${JSON.stringify({ type: "error", error: { type: kind, message } })}`);
	const BAD_REQUEST = anthropicError(400, "invalid_request_error", "messages.3: unsupported block");
	const OVERFLOW = anthropicError(
		400,
		"invalid_request_error",
		"prompt is too long: 1200000 tokens > 1000000 maximum",
	);
	/**
	 * Opus's chain with Fable alone. A failed turn of a fallback walks on in Opus's chain, so a fallback that fails
	 * a turn for good is one with no entry after it.
	 */
	const FABLE_ONLY = { [OPUS_ROUTE]: [FABLE_ROUTE] };
	/** Opus refuses the second prompt and Fable serves it; `state.fable` is then what Fable answers. */
	function heldOnFable(options: Partial<RowSessionOptions> = {}) {
		const state: { fable: MockResponse | undefined } = { fable: undefined };
		const session = detour(RATE_LIMITED, {
			...PRODUCTION,
			...options,
			settings: { ...PRODUCTION.settings, ...options.settings },
			answer: (model, attempt) => {
				const route = routeOf(model);
				if (route === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
				return (route === FABLE_ROUTE ? state.fable : undefined) ?? { content: ["ok"] };
			},
		});
		return { ...session, state };
	}
	/** How often the branch records that a failed fallback ended the hold. */
	const endings = (manager: SessionManager) =>
		manager.getBranch().filter(entry => entry.type === "custom" && entry.customType === "fallback-hold-ended").length;

	it.each([
		{ label: "a 400", failed: BAD_REQUEST },
		{ label: "a 401", failed: anthropicError(401, "authentication_error", "invalid x-api-key") },
		{ label: "a 404", failed: anthropicError(404, "not_found_error", "model: claude-fable-5-2") },
		{ label: "a context overflow", failed: OVERFLOW },
	])(
		"compaction: a held fallback without a chain of its own that ends a turn with $label loses the hold",
		async ({ failed }) => {
			const { live, requests, state } = heldOnFable({ chains: FABLE_ONLY });
			await fallBack(live);
			expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, FABLE_ROUTE]);
			state.fable = failed;
			await settle(turn(live, "third, failed by Fable"));
			expect(requests.at(-1)?.route).toBe(FABLE_ROUTE);
			const before = requests.length;
			await turn(live, "fourth");
			await turn(live, "fifth");
			// After an overflow, the maintenance before the next turn still tries its compaction on Fable.
			const turns = requests.slice(before).filter(request => request.by === "agent");
			expect(routesOf(turns)).toEqual([OPUS_ROUTE, OPUS_ROUTE]);
		},
	);

	it("compaction: a prompt that overflows the fallback, and its handoff too, goes to Opus on the next turn", async () => {
		const { live, requests } = detour(RATE_LIMITED, {
			...PRODUCTION,
			chains: FABLE_ONLY,
			settings: PRODUCTION.settings,
			answer: (model, attempt, context) => {
				if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["ok"] };
				return JSON.stringify(context.messages).includes("HUGE") ? OVERFLOW : { content: ["ok"] };
			},
		});
		await fallBack(live);
		await settle(turn(live, "HUGE prompt"));
		expect(requests.at(-1)?.route).toBe(FABLE_ROUTE);
		const before = requests.length;
		await turn(live, "next");
		const turns = requests.slice(before).filter(request => request.by === "agent");
		expect(new Set(routesOf(turns))).toEqual(new Set([OPUS_ROUTE]));
	});

	it.each([
		{ label: "a 429", failed: RATE_LIMITED, maxRetries: 0 },
		{ label: "a 429 with its retries spent", failed: RATE_LIMITED, maxRetries: 2 },
		{ label: "a bare 429", failed: failure("429 Too Many Requests"), maxRetries: 0 },
		{ label: "a 529", failed: anthropicError(529, "overloaded_error", "Overloaded"), maxRetries: 0 },
		{ label: "a 503 with its retries spent", failed: OVERLOADED, maxRetries: 2 },
		{ label: "a 500", failed: failure("500 internal server error"), maxRetries: 0 },
		{ label: "a lost connection", failed: failure("Connection error: socket hang up"), maxRetries: 1 },
	])("compaction: $label of the held fallback that ends the turn keeps the hold", async ({ failed, maxRetries }) => {
		const { live, requests, state, sessionManager } = heldOnFable({
			chains: { [OPUS_ROUTE]: [FABLE_ROUTE] },
			maxRetries,
		});
		await turn(live, "first, on Opus");
		await turn(live, "second, refused by Opus");
		// Opus still cools, so nothing can serve the turn Fable fails.
		expect(rows.isCooling(OPUS_ROUTE)).toBe(true);
		state.fable = failed;
		await settle(turn(live, "third, failed by Fable"));
		expect(requests.at(-1)?.route).toBe(FABLE_ROUTE);
		expect(endings(sessionManager)).toBe(0);
		state.fable = undefined;
		clockAt(Date.now() + HOUR_MS);
		const before = requests.length;
		await turn(live, "fourth");
		expect(routesOf(requests.slice(before))).toEqual([FABLE_ROUTE]);
	});

	it("compaction: a fallback that serves again while Opus cools is held again", async () => {
		const { live, requests, state, sessionManager } = heldOnFable({ chains: FABLE_ONLY });
		await turn(live, "first, on Opus");
		await turn(live, "second, refused by Opus");
		state.fable = BAD_REQUEST;
		await settle(turn(live, "third, failed by Fable"));
		expect(endings(sessionManager)).toBe(1);
		state.fable = undefined;
		expect(rows.isCooling(OPUS_ROUTE)).toBe(true);
		// The 400 cools Fable too; only Opus cools from here on.
		const opusUntil = rows.coolingUntil(OPUS_ROUTE)!;
		rows.registry.clearSuppressedSelectors();
		rows.registry.suppressSelector(OPUS_ROUTE, opusUntil, { cause: "rate limit" });
		await turn(live, "fourth, served by Fable");
		expect(requests.at(-1)?.route).toBe(FABLE_ROUTE);
		pastCooldown(OPUS_ROUTE);
		await turn(live, "fifth");
		expect(requests.at(-1)?.route).toBe(FABLE_ROUTE);
	});

	it("compaction: a turn the person aborts on the fallback keeps the hold", async () => {
		const { live, requests, state, sessionManager } = heldOnFable();
		await fallBack(live);
		const sent = Promise.withResolvers<void>();
		const send = live.agent.streamFn;
		live.agent.streamFn = async (...request) => {
			const stream = await send(...request);
			sent.resolve();
			return stream;
		};
		state.fable = { delayMs: 60_000, content: ["late"] };
		const aborted = settle(turn(live, "third, aborted"));
		await sent.promise;
		await live.abort();
		await aborted;
		expect(endings(sessionManager)).toBe(0);
		state.fable = undefined;
		await turn(live, "fourth");
		expect(requests.at(-1)?.route).toBe(FABLE_ROUTE);
	});

	it.each([
		{ label: "a 400", failed: BAD_REQUEST },
		{ label: "a context overflow", failed: OVERFLOW },
	])("compaction: a session resumed after its fallback ended a turn with $label goes to Opus", async ({ failed }) => {
		const first = heldOnFable({ chains: FABLE_ONLY });
		await fallBack(first.live);
		first.state.fable = failed;
		await settle(turn(first.live, "third, failed by Fable"));
		const second = detour(RATE_LIMITED, {
			...PRODUCTION,
			chains: FABLE_ONLY,
			settings: PRODUCTION.settings,
			sessionManager: first.sessionManager,
			answer: () => ({ content: ["ok"] }),
		});
		await turn(second.live, "after the resume");
		expect(routesOf(second.requests)).toEqual([OPUS_ROUTE]);
	});

	it("cooldown: a fallback that ends a turn with a 400 records nothing about a hold", async () => {
		const { live, state, requests, sessionManager } = heldOnFable({
			chains: FABLE_ONLY,
			settings: { "retry.fallbackReturn": "cooldown" },
		});
		await turn(live, "first, on Opus");
		await turn(live, "second, refused by Opus");
		state.fable = BAD_REQUEST;
		await settle(turn(live, "third, failed by Fable"));
		expect(requests.at(-1)?.route).toBe(FABLE_ROUTE);
		expect(endings(sessionManager)).toBe(0);
	});

	it("compaction: a held fallback that ends a turn with a terminal 413 under an active goal loses the hold, as without a goal", async () => {
		const run = async (goal: boolean) => {
			let dead = false;
			const { live, requests, sessionManager } = detour(RATE_LIMITED, {
				settings: { "retry.fallbackReturnMaxTokens": 20_000, "compaction.methodOrder": ["shake"] },
				answer: (model, attempt) => {
					if (routeOf(model) === OPUS_ROUTE) return attempt === 2 ? RATE_LIMITED : { content: ["Opus answered"] };
					return dead
						? { stopReason: "error", errorMessage: "413 request_too_large: too many images for this model" }
						: { content: ["fallback answered"] };
				},
			});
			// The mock carries no HTTP status: give the 413 its status, as a provider does.
			const send = live.agent.streamFn;
			live.agent.streamFn = async (...args) => {
				const stream = await send(...args);
				const push = stream.push.bind(stream);
				stream.push = event => {
					if (event.type === "error" && event.error.errorMessage?.startsWith("413 "))
						event.error.errorStatus = 413;
					push(event);
				};
				return stream;
			};
			await fallBack(live);
			expect(routesOf(requests)).toEqual([OPUS_ROUTE, OPUS_ROUTE, GPT_ROUTE]);
			clockAt(Date.now() + 2 * HOUR_MS);
			if (goal) {
				const now = Date.now();
				live.setGoalModeState({
					enabled: true,
					mode: "active",
					goal: {
						id: "goal",
						objective: "finish the work",
						status: "active",
						tokensUsed: 0,
						timeUsedSeconds: 0,
						createdAt: now,
						updatedAt: now,
					},
				});
			}
			dead = true;
			const before = requests.length;
			for (const text of ["413 on the held route", "try a new turn", "try another new turn"]) {
				await settle(turn(live, text));
			}
			const branch = sessionManager.getBranchView();
			rows.registry.clearSuppressedSelectors();
			return {
				routes: routesOf(requests.slice(before)).filter(route => route === OPUS_ROUTE || route === GPT_ROUTE),
				holdsEnded: branch.filter(entry => entry.type === "custom" && entry.customType === "fallback-hold-ended")
					.length,
			};
		};
		const withoutGoal = await run(false);
		expect(withoutGoal).toEqual({ routes: [GPT_ROUTE, OPUS_ROUTE, OPUS_ROUTE], holdsEnded: 1 });
		expect(await run(true)).toEqual(withoutGoal);
	});
});

describe("retry.fallbackReturn: where a held session compacts", () => {
	/** A second session over `first`'s transcript, as a resume or a revived subagent opens it: its agent starts on Opus. */
	function resume(first: RowSession, settings: Record<string, unknown> = {}, reply = "ok"): RowSession {
		return detour(RATE_LIMITED, {
			sessionManager: first.sessionManager,
			answer: () => ({ content: [reply] }),
			settings,
		});
	}

	it("compaction: a held session resumed over the same transcript writes its summary on the fallback, so Opus never gets the whole context", async () => {
		const first = detour(RATE_LIMITED);
		await fallBack(first.live);
		const second = resume(first);
		// The transcript's own model serves until a run chooses its route.
		expect(routeOf(second.live.model!)).toBe(OPUS_ROUTE);
		await second.live.compact();
		expect(second.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(true);
		expect(second.requests.length).toBeGreaterThan(0);
		expect(new Set(routesOf(second.requests))).toEqual(new Set([GPT_ROUTE]));
		// Opus reads the summary, so it ends the hold: the next turn goes back with the compacted context.
		await turn(second.live, "after the compaction");
		expect(routesOf(second.requests).at(-1)).toBe(OPUS_ROUTE);
		expect(JSON.stringify(second.requests.at(-1)!.context.messages)).not.toContain("first, on Opus");
	});

	it("compaction: a held session resumed over the same transcript writes its handoff on the fallback", async () => {
		const first = detour(RATE_LIMITED);
		await fallBack(first.live);
		const second = resume(first, {}, "## Goal\nContinue from here");
		await second.live.compact(undefined, { mode: "handoff" });
		expect(JSON.stringify(second.sessionManager.getBranch().find(entry => entry.type === "compaction"))).toContain(
			"Continue from here",
		);
		expect(second.requests.length).toBeGreaterThan(0);
		expect(new Set(routesOf(second.requests))).toEqual(new Set([GPT_ROUTE]));
	});

	it("compaction: a held session resumed over the same transcript writes its handoff on Opus when the fallback has no key", async () => {
		const first = detour(RATE_LIMITED);
		await fallBack(first.live);
		const second = resume(first);
		const getApiKey = rows.registry.getApiKey.bind(rows.registry);
		const keys = vi
			.spyOn(rows.registry, "getApiKey")
			.mockImplementation(async (...args: Parameters<typeof getApiKey>) =>
				args[0].provider === "openai" ? undefined : getApiKey(...args),
			);
		try {
			// The mock's reply is no handoff document, so the handoff fails after its request; it must not fail before.
			const { error } = await settle(second.live.compact(undefined, { mode: "handoff" }));
			expect(String(error ?? "")).not.toContain("No API key");
		} finally {
			keys.mockRestore();
		}
		expect(routesOf(second.requests.filter(request => request.by === "side"))).toEqual([OPUS_ROUTE]);
	});

	it.each([
		{ label: "small instructions: returns", focus: "small focus", want: OPUS_ROUTE },
		{
			label: "instructions over the limit: stays",
			focus: `BIG ${"lorem ipsum dolor sit ".repeat(6_000)}`,
			want: GPT_ROUTE,
		},
	])(
		"retry.fallbackReturnMaxTokens counts the handoff's own instructions of a held session resumed over the same transcript, $label",
		async ({ focus, want }) => {
			const limit = { "retry.fallbackReturnMaxTokens": 20_000 };
			const first = detour(RATE_LIMITED, { settings: limit });
			await fallBack(first.live);
			const second = resume(first, limit);
			await settle(second.live.compact(focus, { mode: "handoff" }));
			const side = second.requests.filter(request => request.by === "side");
			expect(JSON.stringify(side[0]?.context.messages)).toContain(focus.slice(0, 11));
			expect(routesOf(side)).toEqual([want]);
		},
	);

	it("compaction: a held session resumed over the same transcript does not compact natively on Opus", async () => {
		const first = detour(RATE_LIMITED);
		await fallBack(first.live);
		const second = resume(first, { "compaction.methodOrder": ["remote", "soft"] });
		await second.live.compact();
		expect(second.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(true);
		expect(second.requests.length).toBeGreaterThan(0);
		expect(new Set(routesOf(second.requests))).toEqual(new Set([GPT_ROUTE]));
	});

	it("compaction: a held session resumed while its fallback cools compacts on Opus, as without the hold", async () => {
		const first = detour(RATE_LIMITED);
		await fallBack(first.live);
		const second = resume(first);
		rows.registry.suppressSelector(GPT_ROUTE, Date.now() + HOUR_MS, { cause: "rate limit" });
		await second.live.compact();
		expect(second.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(true);
		expect(second.requests.length).toBeGreaterThan(0);
		expect(new Set(routesOf(second.requests))).toEqual(new Set([OPUS_ROUTE]));
	});

	it("compaction: a held session's /compact is written on the fallback", async () => {
		const { live, requests } = detour(RATE_LIMITED);
		await fallBack(live);
		await turn(live, "third");
		const before = requests.length;
		await live.compact();
		expect(requests.length).toBeGreaterThan(before);
		expect(new Set(routesOf(requests.slice(before)))).toEqual(new Set([GPT_ROUTE]));
	});

	it.each([
		{ label: "cooldown: a session resumed after its fallback served", setting: "cooldown" },
		{ label: "compaction: a session resumed after a compaction ended its hold", setting: "compaction" },
	])("$label compacts on Opus", async ({ setting }) => {
		const first = detour(RATE_LIMITED, { settings: { "retry.fallbackReturn": setting } });
		await fallBack(first.live);
		if (setting === "compaction") {
			await first.live.compact();
			await turn(first.live, "after the compaction");
		}
		const second = resume(first, { "retry.fallbackReturn": setting });
		await second.live.compact();
		expect(second.requests.length).toBeGreaterThan(0);
		expect(new Set(routesOf(second.requests))).toEqual(new Set([OPUS_ROUTE]));
	});

	it("compaction: a session no rate limit moved compacts on Opus", async () => {
		const { live, requests } = detour(RATE_LIMITED, { answer: () => ({ content: ["ok"] }) });
		await turn(live, "first, on Opus");
		const before = requests.length;
		await live.compact();
		expect(requests.length).toBeGreaterThan(before);
		expect(new Set(routesOf(requests.slice(before)))).toEqual(new Set([OPUS_ROUTE]));
	});
});
