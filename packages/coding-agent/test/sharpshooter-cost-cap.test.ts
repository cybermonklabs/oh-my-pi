/**
 * Sharpshooter's consolidation pass sends the bank's queued deltas to a model on a timer, outside any agent loop, and
 * spends the money of the session it works for. The pass reads that session's cost gate as each attempt is
 * dispatched (`CostCapError`, nothing sent, no retry) and again as the last step before its first HTTP send, sends
 * nothing for a session that released the timer, and charges each attempt's reported usage, a failed one's included,
 * to that gate and that session's journal before it decides to retry. The loop guard's continuation of an admitted
 * attempt is part of it: sent, and charged with the cut attempt's spend, on a transport that reports its send too.
 * The bank's shared scheduler works for the oldest session still holding it, with that session's id and cap, read
 * again after the tick's disk read: a capped holder's tick starts no pass, nor does one for a holder released or
 * capped meanwhile, and once a holder is released the next holder's tick sends. Under `/pause`, a held continuation
 * whose owner goes away ends at once and keeps the cut attempt's spend, and a pass held as it is dispatched reads its
 * timer after it waits for its provider slot, on a custom api as over HTTP. A scheduled pass lives as long as the hold
 * it works for: a holder's release, the last one's or one that leaves another holder, ends its continuation, in a
 * `/pause` wait or in a wait for a busy provider slot, and settles once the cut spend is charged to its journal; a
 * session's dispose seals that journal only after it, also for the pass of a hold a memory backend switch ended
 * before, and a dispose whose bound ends first reports the pass it gave up on, with no unhandled rejection.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	clearCustomApis,
	registerCustomApi,
	type ThinkingContent,
	type ToolCall,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as requestDebug from "@oh-my-pi/pi-ai/utils/request-debug";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { LeftoverProcessTracker } from "@oh-my-pi/pi-coding-agent/session/leftover-processes";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as consolidate from "@oh-my-pi/pi-coding-agent/sharpshooter/consolidate";
import * as paths from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import * as queue from "@oh-my-pi/pi-coding-agent/sharpshooter/queue";
import { startSharpshooterScheduler } from "@oh-my-pi/pi-coding-agent/sharpshooter/scheduler";
import type { SharpshooterDelta } from "@oh-my-pi/pi-coding-agent/sharpshooter/types";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { observeGateWait } from "./helpers/pause-gate";

const API = "test-sharpshooter-cost-cap";
const PROVIDER = "sharpshooter-cost-cap";
const MODEL_ID = "sharpshooter-cost-cap-model";
const SESSION_A = ["01900000", "0000", "7000", "8000", "00000000000a"].join("-");
const SESSION_B = ["01900000", "0000", "7000", "8000", "00000000000b"].join("-");
/** What one consolidation pass costs. */
const PASS_COST = 0.25;

interface Harness {
	agentDir: string;
	cwd: string;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionId: string;
}

/**
 * A bank under `root` with one queued delta, whose consolidation model is a test model on {@link API}, or on
 * `endpoint`'s api (and transport) at its base URL.
 */
async function createHarness(
	root: string,
	endpoint?: { api: string; baseUrl: string; transport?: "pi-native" },
): Promise<Harness> {
	const modelRegistry = new ModelRegistry(createInMemoryAuthStorage(), path.join(root, "models.yml"));
	modelRegistry.registerProvider(PROVIDER, {
		api: endpoint?.api ?? API,
		baseUrl: endpoint?.baseUrl ?? "http://127.0.0.1:9/v1",
		...(endpoint?.transport && { transport: endpoint.transport }),
		apiKey: "test-key",
		models: [
			{
				id: MODEL_ID,
				name: "Sharpshooter Cost Cap Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32_000,
				maxTokens: 8_192,
			},
		],
	});
	const harness: Harness = {
		agentDir: path.join(root, "agent"),
		cwd: path.join(root, "project"),
		settings: Settings.isolated({
			"sharpshooter.model": `${PROVIDER}/${MODEL_ID}`,
			"sharpshooter.intervalMinutes": 5,
		}),
		modelRegistry,
		sessionId: SESSION_A,
	};
	const delta: SharpshooterDelta = {
		v: 1,
		kind: "architecture_decision",
		statement: "Keep one boundary.",
		source: "explicit_user",
		evidence: "Keep one boundary.",
		friction: { corrective: false, regression: false, subtle: true },
		sessionId: SESSION_A,
		ts: Date.now(),
	};
	await queue.appendSharpshooterDelta(harness.agentDir, harness.cwd, delta);
	return harness;
}

/**
 * The model api: records the session id of each request that reaches it and answers, as a provider streams it, with
 * one `replace_memory_files` call holding the three memory files, costing {@link PASS_COST}. With `failedAttemptCost`,
 * the first request fails instead with a retryable 503 that reports that much usage. It is reached only through
 * pi-ai's dispatch, after the request's holds.
 */
function mockModelApi(failedAttemptCost?: number): Array<{ sessionId: string | undefined }> {
	const requests: Array<{ sessionId: string | undefined }> = [];
	registerCustomApi(API, (_model, _context, options) => {
		requests.push({ sessionId: options?.sessionId });
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "replace-1",
			name: "replace_memory_files",
			arguments: {
				files: [
					{ name: "architecture.md", content: "# Architecture\n\n- Keep boundaries explicit." },
					{ name: "product.md", content: "# Product\n\n- Prefer the direct workflow." },
					{ name: "style.md", content: "# Style\n\n- Use restrained contrast." },
				],
			},
		};
		const message: AssistantMessage = {
			role: "assistant",
			api: API,
			provider: PROVIDER,
			model: MODEL_ID,
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: PASS_COST },
			},
			timestamp: Date.now(),
			stopReason: "toolUse",
			content: [toolCall],
		};
		const stream = new AssistantMessageEventStream();
		if (failedAttemptCost !== undefined && requests.length === 1) {
			const failure: AssistantMessage = {
				...message,
				content: [],
				stopReason: "error",
				errorStatus: 503,
				errorMessage: "Service unavailable after output",
				usage: { ...message.usage, cost: { ...message.usage.cost, total: failedAttemptCost } },
			};
			queueMicrotask(() => {
				stream.push({ type: "start", partial: failure });
				stream.push({ type: "error", reason: "error", error: failure });
			});
			return stream;
		}
		queueMicrotask(() => {
			stream.push({ type: "start", partial: { ...message, content: [] } });
			stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		});
		return stream;
	});
	return requests;
}

/** A reply from the test model on `api`, reporting usage that costs `cost`. */
function reply(api: string, cost: number, message: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		api,
		provider: PROVIDER,
		model: MODEL_ID,
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		timestamp: Date.now(),
		stopReason: "stop",
		content: [],
		...message,
	};
}

/** A reply that reasons in a loop, one line over and over, as a provider streams it: the loop guard cuts it. */
function loopingReply(api: string, cost: number): AssistantMessageEvent[] {
	const line = "I will check the memory files once more before I answer.\n";
	const thinking: ThinkingContent = { type: "thinking", thinking: "" };
	const partial = reply(api, cost, { content: [thinking] });
	const events: AssistantMessageEvent[] = [
		{ type: "start", partial },
		{ type: "thinking_start", contentIndex: 0, partial },
	];
	for (let index = 0; index < 60; index++) {
		thinking.thinking += line;
		events.push({ type: "thinking_delta", contentIndex: 0, delta: line, partial });
	}
	events.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial });
	events.push({ type: "done", reason: "stop", message: partial });
	return events;
}

/** The `replace_memory_files` reply that ends a pass, as a provider streams it. */
function toolCallReply(api: string, cost: number): AssistantMessageEvent[] {
	const toolCall: ToolCall = {
		type: "toolCall",
		id: "replace-1",
		name: "replace_memory_files",
		arguments: {
			files: [
				{ name: "architecture.md", content: "# Architecture\n\n- Keep boundaries explicit." },
				{ name: "product.md", content: "# Product\n\n- Prefer the direct workflow." },
				{ name: "style.md", content: "# Style\n\n- Keep names plain." },
			],
		},
	};
	const message = reply(api, cost, { stopReason: "toolUse", content: [toolCall] });
	return [
		{ type: "start", partial: { ...message, content: [] } },
		{ type: "toolcall_start", contentIndex: 0, partial: message },
		{ type: "toolcall_end", contentIndex: 0, toolCall, partial: message },
		{ type: "done", reason: "toolUse", message },
	];
}

/** A session's gate with a $1 cap that has spent `spent`. */
function gate(spent: number): CostGate {
	return new CostGate(Settings.isolated({ "session.maxCost": 1 }), spent, () => {});
}

afterEach(() => {
	vi.restoreAllMocks();
	clearCustomApis();
});

describe("sharpshooter consolidation and the session's cost cap", () => {
	it("a capped session's pass sends nothing, retries nothing and ends in an error", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const harness = await createHarness(temp.path());
		const requests = mockModelApi();
		const capped = gate(1.2);
		const admit = vi.spyOn(capped, "admit");

		const result = await consolidate.runSharpshooterConsolidation({
			...harness,
			costGate: () => capped,
			force: true,
		});

		expect(requests).toHaveLength(0);
		expect(result).toMatchObject({ ran: false, reason: "error" });
		expect(result.error).toContain("Cost cap reached:");
		expect(admit).toHaveBeenCalledTimes(1);
		expect(capped.spent).toBe(1.2);
		expect(await queue.listSharpshooterDeltas(harness.agentDir, harness.cwd)).toHaveLength(1);
	});

	it("below the cap the pass sends one request", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const harness = await createHarness(temp.path());
		const requests = mockModelApi();

		const result = await consolidate.runSharpshooterConsolidation({
			...harness,
			costGate: () => gate(0.5),
			force: true,
		});

		expect(requests).toEqual([{ sessionId: SESSION_A }]);
		expect(result).toEqual({ ran: true, sessions: 1, deltas: 1 });
	});

	it("charges what the pass cost to the session's gate", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const harness = await createHarness(temp.path());
		const requests = mockModelApi();
		const below = gate(0.5);

		await consolidate.runSharpshooterConsolidation({ ...harness, costGate: () => below, force: true });

		expect(requests).toHaveLength(1);
		expect(below.spent).toBeCloseTo(0.5 + PASS_COST, 10);
	});

	it("the scheduler starts no pass for a capped holder, and works for the next holder once it is released", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const a = await createHarness(temp.path());
		const b: Harness = { ...a, sessionId: SESSION_B };
		const stateFile = path.join(paths.sharpshooterBankDir(a.agentDir, a.cwd), "state.json");
		const requests = mockModelApi();
		const gateA = gate(1.2);
		const gateB = gate(0.5);
		// The timer's callback, so the test fires it instead of waiting a minute.
		const ticks: Array<() => void> = [];
		const realSetInterval = globalThis.setInterval;
		vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: () => void, ms?: number) => {
			if (ms === 60_000) ticks.push(handler);
			return realSetInterval(handler, ms);
		}) as unknown as typeof setInterval);
		// A tick that works for a holder reads the bank's queue in its first step, before it awaits anything; the
		// pass it then starts is awaited through this spy, since the timer's tick hands back no promise.
		const queueRead = vi.spyOn(queue, "sharpshooterQueueDepth");
		const started = Promise.withResolvers<consolidate.SharpshooterConsolidationResult>();
		const runPass = consolidate.runSharpshooterConsolidation;
		vi.spyOn(consolidate, "runSharpshooterConsolidation").mockImplementation(options => {
			const pass = runPass(options);
			started.resolve(pass);
			return pass;
		});

		// A starts the bank's timer, which ticks at once for A.
		const releaseA = startSharpshooterScheduler({ ...a, costGate: () => gateA });
		let releaseB: (() => void) | undefined;
		try {
			expect(queueRead).not.toHaveBeenCalled();
			// B joins; the timer fires while A, the oldest holder, still holds it.
			releaseB = startSharpshooterScheduler({ ...b, costGate: () => gateB });
			expect(ticks).toHaveLength(1);
			ticks[0]!();
			expect(queueRead).not.toHaveBeenCalled();
			expect(requests).toHaveLength(0);
			expect(fs.existsSync(stateFile)).toBe(false);

			// A is released: the next tick works for B, with B's session id and B's gate.
			releaseA();
			ticks[0]!();
			expect(queueRead).toHaveBeenCalledTimes(1);
			const result = await started.promise;

			expect(result).toEqual({ ran: true, sessions: 1, deltas: 1 });
			expect(requests).toEqual([{ sessionId: SESSION_B }]);
			expect(gateB.spent).toBeCloseTo(0.5 + PASS_COST, 10);
			expect(gateA.spent).toBe(1.2);
		} finally {
			releaseA();
			releaseB?.();
		}
	});

	it.each([0, 0.75])(
		"a failed attempt's reported usage ($%s) is charged before the retry",
		async failedAttemptCost => {
			using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
			const harness = await createHarness(temp.path());
			const requests = mockModelApi(failedAttemptCost);
			const cost = gate(0.5);

			const result = await consolidate.runSharpshooterConsolidation({
				...harness,
				costGate: () => cost,
				force: true,
			});

			if (failedAttemptCost === 0) {
				expect(requests).toHaveLength(2);
				expect(result.ran).toBe(true);
				expect(cost.spent).toBeCloseTo(0.5 + PASS_COST, 10);
			} else {
				expect(requests).toHaveLength(1);
				expect(result).toMatchObject({ ran: false, reason: "error" });
				expect(result.error).toContain("Cost cap reached:");
				expect(cost.spent).toBeCloseTo(1.25, 10);
			}
		},
	);

	it.each([false, true])(
		"a pass for a session that released the timer sends nothing (released: %s)",
		async released => {
			using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
			const harness = await createHarness(temp.path());
			const requests = mockModelApi();
			const below = gate(0.5);

			const result = await consolidate.runSharpshooterConsolidation({
				...harness,
				costGate: () => below,
				holds: () => !released,
				force: true,
			});

			if (released) {
				expect(requests).toHaveLength(0);
				expect(result).toMatchObject({ ran: false, reason: "error" });
				expect(result.error).toContain("released the bank's timer");
				expect(below.spent).toBe(0.5);
			} else {
				expect(requests).toEqual([{ sessionId: SESSION_A }]);
				expect(result).toEqual({ ran: true, sessions: 1, deltas: 1 });
			}
		},
	);

	it("writes what the pass cost to the session's journal, so a gate rebuilt from it keeps it", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const harness = await createHarness(temp.path());
		const requests = mockModelApi();
		const manager = SessionManager.inMemory(temp.path());
		manager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
		const earlier = createAssistantMessage("earlier reply");
		earlier.usage.cost.total = 0.5;
		manager.appendMessage(earlier);
		const running = gate(manager.getUsageStatistics().cost);

		await consolidate.runSharpshooterConsolidation({
			...harness,
			costGate: () => running,
			usageLedger: manager,
			force: true,
		});

		expect(requests).toHaveLength(1);
		expect(running.spent).toBeCloseTo(0.5 + PASS_COST, 10);
		expect(gate(manager.getUsageStatistics().cost).spent).toBeCloseTo(0.5 + PASS_COST, 10);
		const journaled = manager.getEntries().filter(entry => entry.type === "model_usage");
		expect(journaled).toMatchObject([{ purpose: "sharpshooter:consolidate", model: MODEL_ID }]);
	});

	it.each([false, true])(
		"a cap crossed after the dispatch, while the request is dumped, holds the HTTP send (crossed: %s)",
		async crossed => {
			using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
			let requests = 0;
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: () => {
					requests += 1;
					return Response.json({ error: { message: "rejected by the test server" } }, { status: 400 });
				},
			});
			try {
				const harness = await createHarness(temp.path(), {
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
				});
				const running = gate(0.5);
				// PI_REQ_DEBUG's dump runs after the dispatch's hold and before the send; the cap is crossed there.
				const session: requestDebug.RequestDebugSession = {
					id: 0,
					requestPath: "",
					responsePath: "",
					openResponseLog: async () => ({ write() {}, close: async () => {} }),
					wrapResponse: async response => response,
				};
				let dumps = 0;
				vi.spyOn(requestDebug, "isRequestDebugEnabled").mockReturnValue(true);
				vi.spyOn(requestDebug, "createFetchRequestDebugSession").mockImplementation(async () => {
					dumps += 1;
					if (crossed && dumps === 1) running.record(0.6);
					return session;
				});

				const result = await consolidate.runSharpshooterConsolidation({
					...harness,
					costGate: () => running,
					force: true,
				});

				// Control (not crossed): the request goes out and the test server rejects it. A refusal is final: the
				// transport does not retry it, so the request is dumped once.
				expect({ requests, dumps, ran: result.ran }).toEqual({ requests: crossed ? 0 : 1, dumps: 1, ran: false });
				expect(result.error).toContain(crossed ? "Cost cap reached:" : "rejected by the test server");
				expect(running.spent).toBeCloseTo(crossed ? 1.1 : 0.5, 10);
			} finally {
				server.stop(true);
			}
		},
		30_000,
	);

	it.each(["custom api", "pi-native"])(
		"a loop guard's continuation after the cap was crossed is sent, and charged with the cut attempt's spend (%s)",
		async transport => {
			using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
			const manager = SessionManager.inMemory(temp.path());
			const running = gate(0.5);
			// The first request reasons in a loop that the loop guard cuts, at $0.10, and meanwhile the session crosses
			// its cap; the continuation answers, at $0.25. The turn's message reports $0.35.
			const requests: number[] = [];
			const answer = (messages: number, api: string): AssistantMessageEvent[] => {
				requests.push(messages);
				if (requests.length > 1) return toolCallReply(api, PASS_COST);
				running.record(0.6);
				return loopingReply(api, 0.1);
			};
			// pi-native sends over HTTP and reports its send (`onSend`) without building a payload here (`onPayload`).
			const server =
				transport === "pi-native"
					? Bun.serve({
							port: 0,
							hostname: "127.0.0.1",
							fetch: async request => {
								if (!new URL(request.url).pathname.endsWith("/v1/pi/stream")) {
									return new Response("not found", { status: 404 });
								}
								const body = (await request.json()) as { context: { messages: unknown[] } };
								const frames = answer(body.context.messages.length, "openai-completions");
								return new Response(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
									headers: { "content-type": "text/event-stream" },
								});
							},
						})
					: undefined;
			try {
				const harness = await createHarness(
					temp.path(),
					server && {
						api: "openai-completions",
						baseUrl: `http://127.0.0.1:${server.port}`,
						transport: "pi-native",
					},
				);
				if (!server) {
					registerCustomApi(API, (_model, context, options) => {
						const stream = new AssistantMessageEventStream();
						const events = answer(context.messages.length, API);
						queueMicrotask(() => {
							for (const event of events) {
								if (options?.signal?.aborted) return;
								stream.push(event);
							}
						});
						return stream;
					});
				}

				const result = await consolidate.runSharpshooterConsolidation({
					...harness,
					costGate: () => running,
					usageLedger: manager,
					force: true,
				});

				const journaled = manager
					.getEntries()
					.filter(entry => entry.type === "model_usage")
					.map(entry => Number((entry as { usage: { cost: { total: number } } }).usage.cost.total.toFixed(10)));
				expect({
					requests: requests.length,
					continued: requests[1]! > requests[0]!,
					ran: result.ran,
					spent: Number(running.spent.toFixed(10)),
					journaled,
				}).toEqual({ requests: 2, continued: true, ran: true, spent: 1.45, journaled: [0.35] });
			} finally {
				server?.stop(true);
			}
		},
		30_000,
	);

	it.each([false, true])(
		"a loop guard's continuation that /pause holds keeps the cut attempt's spend (owner goes away: %s)",
		async ownerGoesAway => {
			using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
			const manager = SessionManager.inMemory(temp.path());
			const running = gate(0.5);
			const owner = new AbortController();
			// The first request reasons in a loop that the loop guard cuts, at $0.10, and /pause comes on while it
			// streams, so the continuation waits. The continuation answers, at $0.25.
			const requests: number[] = [];
			registerCustomApi(API, (_model, context, options) => {
				requests.push(context.messages.length);
				if (requests.length === 1) agentPauseGate.pause();
				const events = requests.length > 1 ? toolCallReply(API, PASS_COST) : loopingReply(API, 0.1);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					for (const event of events) {
						if (options?.signal?.aborted) return;
						stream.push(event);
					}
				});
				return stream;
			});
			const wait = observeGateWait();
			try {
				const harness = await createHarness(temp.path());
				const pass = consolidate.runSharpshooterConsolidation({
					...harness,
					costGate: () => running,
					usageLedger: manager,
					signal: owner.signal,
					force: true,
				});
				await wait.parked;
				expect(requests).toHaveLength(1);
				// With its owner gone, the pass ends before any resume: the session that owned it may be closing.
				if (ownerGoesAway) owner.abort(new Error("owner went away"));
				else agentPauseGate.resume();
				const result = await pass;

				const journaled = manager
					.getEntries()
					.flatMap(entry => (entry.type === "model_usage" ? [Number(entry.usage.cost.total.toFixed(10))] : []));
				expect({
					requests: requests.length,
					ran: result.ran,
					spent: Number(running.spent.toFixed(10)),
					journaled,
				}).toEqual(
					ownerGoesAway
						? { requests: 1, ran: false, spent: 0.6, journaled: [0.1] }
						: { requests: 2, ran: true, spent: 0.85, journaled: [0.35] },
				);
				if (ownerGoesAway) expect(result.error).toContain("owner went away");
			} finally {
				wait.restore();
				agentPauseGate.resume();
			}
		},
	);

	it.each([
		["custom api", false],
		["custom api", true],
		["http", false],
		["http", true],
	] as const)(
		"a pass that /pause holds as it is dispatched reads its timer after it waits for its provider slot (%s, released: %s)",
		async (transport, released) => {
			using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
			let httpRequests = 0;
			const server =
				transport === "http"
					? Bun.serve({
							port: 0,
							hostname: "127.0.0.1",
							fetch: () => {
								httpRequests += 1;
								return Response.json({ error: { message: "rejected by the test server" } }, { status: 400 });
							},
						})
					: undefined;
			// The custom api calls neither request hook and sends without the request's fetch.
			const modelRequests = server ? undefined : mockModelApi();
			// One request to the provider at a time. The dispatch gives its slot up for the pause and takes it again
			// after; that second slot waits for the test.
			const slotAsked = Promise.withResolvers<void>();
			const slotGranted = Promise.withResolvers<void>();
			let slots = 0;
			const broker = ai.__providerInFlightForTesting.getBroker();
			ai.configureProviderMaxInFlightRequests({ [PROVIDER]: 1 });
			ai.configureProviderSlotBroker({
				acquire: async () => {
					slots += 1;
					if (slots === 2) {
						slotAsked.resolve();
						await slotGranted.promise;
					}
					return () => {};
				},
			});
			const wait = observeGateWait();
			let holding = true;
			try {
				const harness = await createHarness(
					temp.path(),
					server && { api: "openai-completions", baseUrl: `http://127.0.0.1:${server.port}/v1` },
				);
				agentPauseGate.pause();
				const pass = consolidate.runSharpshooterConsolidation({
					...harness,
					costGate: () => gate(0.5),
					holds: () => holding,
					force: true,
				});
				await wait.parked;
				agentPauseGate.resume();
				await slotAsked.promise;
				// The session releases the bank's timer while the dispatch waits for its slot.
				if (released) holding = false;
				slotGranted.resolve();
				const result = await pass;

				// Control (not released): the request goes out; the custom api answers, the test server rejects it.
				expect({ requests: modelRequests?.length ?? httpRequests, ran: result.ran }).toEqual({
					requests: released ? 0 : 1,
					ran: !released && !server,
				});
				if (released) expect(result.error).toContain("released the bank's timer");
				else if (server) expect(result.error).toContain("rejected by the test server");
			} finally {
				wait.restore();
				agentPauseGate.resume();
				ai.configureProviderSlotBroker(broker);
				ai.configureProviderMaxInFlightRequests(undefined);
				server?.stop(true);
			}
		},
		30_000,
	);

	it("asks for no Responses WebSocket, whose send runs no last check before it", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const harness = await createHarness(temp.path());
		const requests = mockModelApi();
		const complete = vi.spyOn(ai, "completeSimple");

		await consolidate.runSharpshooterConsolidation({ ...harness, costGate: () => gate(0.5), force: true });

		expect(requests).toHaveLength(1);
		expect(complete.mock.calls.map(call => call[2]?.preferWebsockets)).toEqual([false]);
	});
});

describe("the sharpshooter scheduler reads its holder after the tick's disk read", () => {
	/**
	 * Starts A's then B's hold on one bank, with the tick A's start runs paused in its disk read: the queue read waits
	 * for the returned `depth`, and `stateRead` settles once the state read is done. `runs` holds every pass started.
	 */
	async function pausedTick(root: string, gateA: CostGate, gateB: CostGate) {
		const a = await createHarness(root);
		const b: Harness = { ...a, sessionId: SESSION_B };
		const requests = mockModelApi();
		const ticks: Array<() => void> = [];
		const realSetInterval = globalThis.setInterval;
		vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: () => void, ms?: number) => {
			if (ms === 60_000) ticks.push(handler);
			return realSetInterval(handler, ms);
		}) as unknown as typeof setInterval);
		const depth = Promise.withResolvers<number>();
		vi.spyOn(queue, "sharpshooterQueueDepth").mockImplementationOnce(() => depth.promise);
		const stateRead = Promise.withResolvers<void>();
		const realReadState = paths.readSharpshooterState;
		vi.spyOn(paths, "readSharpshooterState").mockImplementationOnce(async (...args) => {
			const state = await realReadState(...args);
			stateRead.resolve();
			return state;
		});
		const runs: Array<Promise<consolidate.SharpshooterConsolidationResult>> = [];
		const firstRun = Promise.withResolvers<consolidate.SharpshooterConsolidationResult>();
		const realConsolidation = consolidate.runSharpshooterConsolidation;
		vi.spyOn(consolidate, "runSharpshooterConsolidation").mockImplementation(options => {
			const pass = realConsolidation(options);
			runs.push(pass);
			firstRun.resolve(pass);
			return pass;
		});
		// Each tick that works for A reads A's gate before its disk read and again after it.
		const gateReadsOfA: Array<() => void> = [];
		const releaseA = startSharpshooterScheduler({
			...a,
			costGate: () => {
				gateReadsOfA.shift()?.();
				return gateA;
			},
		});
		const releaseB = startSharpshooterScheduler({ ...b, costGate: () => gateB });
		expect(ticks).toHaveLength(1);
		await stateRead.promise;
		return { requests, ticks, depth, runs, firstRun: firstRun.promise, gateReadsOfA, releaseA, releaseB };
	}

	it.each([false, true])("a holder released during the disk read gets no pass (released: %s)", async released => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const gateA = gate(0.5);
		const gateB = gate(0.6);
		const tick = await pausedTick(temp.path(), gateA, gateB);
		try {
			if (released) tick.releaseA();
			tick.depth.resolve(1);
			// B's tick reads the disk for real, so A's paused tick, which needs no more I/O, has ended before any
			// pass B's tick starts.
			if (released) tick.ticks[0]!();
			const result = await tick.firstRun;

			expect(result).toEqual({ ran: true, sessions: 1, deltas: 1 });
			expect(tick.runs).toHaveLength(1);
			expect(tick.requests).toEqual([{ sessionId: released ? SESSION_B : SESSION_A }]);
			if (released) {
				expect(gateA.spent).toBe(0.5);
				expect(gateB.spent).toBeCloseTo(0.6 + PASS_COST, 10);
			}
		} finally {
			tick.releaseA();
			tick.releaseB();
		}
	});

	it("a holder that crossed its cap during the disk read gets no pass", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const gateA = gate(0.5);
		const tick = await pausedTick(temp.path(), gateA, gate(0.6));
		try {
			const readAfterDisk = Promise.withResolvers<void>();
			tick.gateReadsOfA.push(readAfterDisk.resolve);
			gateA.record(0.75);
			tick.depth.resolve(1);
			await readAfterDisk.promise;

			expect(tick.runs).toHaveLength(0);
			expect(tick.requests).toHaveLength(0);
			expect(gateA.spent).toBe(1.25);
		} finally {
			tick.releaseA();
			tick.releaseB();
		}
	});
});

describe("a scheduled pass lives as long as the hold it works for", () => {
	/**
	 * The bank's model: the first request reasons in a loop that the loop guard cuts, at $0.10, and turns `/pause` on
	 * while it streams, so the continuation waits; the continuation answers, at $0.25. Returns each request's context
	 * length.
	 */
	function loopThenPause(): number[] {
		const requests: number[] = [];
		registerCustomApi(API, (_model, context, options) => {
			requests.push(context.messages.length);
			if (requests.length === 1) agentPauseGate.pause();
			const events = requests.length > 1 ? toolCallReply(API, PASS_COST) : loopingReply(API, 0.1);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				for (const event of events) {
					if (options?.signal?.aborted) return;
					stream.push(event);
				}
			});
			return stream;
		});
		return requests;
	}

	/** What `manager`'s journal holds, each entry's cost. */
	function journaled(manager: SessionManager): number[] {
		return manager
			.getEntries()
			.flatMap(entry => (entry.type === "model_usage" ? [Number(entry.usage.cost.total.toFixed(10))] : []));
	}

	/**
	 * One request to the provider at a time, through a broker. The first request's slot and the continuation's are
	 * granted; the continuation gives its slot up for the pause, and the one it asks for after the pause stays with
	 * another request, so that wait ends only with its signal, `endsAfterMs` after the abort, or when the broker is
	 * restored.
	 */
	function busySlotAfterPause(endsAfterMs = 0) {
		const asked = Promise.withResolvers<void>();
		const busy: Array<(reason: unknown) => void> = [];
		let slots = 0;
		const broker = ai.__providerInFlightForTesting.getBroker();
		ai.configureProviderMaxInFlightRequests({ [PROVIDER]: 1 });
		ai.configureProviderSlotBroker({
			acquire: async (_provider, _limit, signal) => {
				slots += 1;
				if (slots < 3) return () => {};
				asked.resolve();
				const wait = Promise.withResolvers<() => void>();
				busy.push(wait.reject);
				const end = (): void => void setTimeout(() => wait.reject(signal?.reason), endsAfterMs);
				if (signal?.aborted) end();
				else signal?.addEventListener("abort", end, { once: true });
				return wait.promise;
			},
		});
		return {
			asked: asked.promise,
			restore(): void {
				for (const reject of busy.splice(0)) reject(new Error("the test restored the slot broker"));
				ai.configureProviderSlotBroker(broker);
				ai.configureProviderMaxInFlightRequests(undefined);
			},
		};
	}

	/** Whether `settling` settles within 5 s: a release that never does reads false, not a test timeout. */
	async function settlesSoon(settling: unknown): Promise<boolean> {
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<false>(resolve => {
			timer = setTimeout(() => resolve(false), 5_000);
		});
		try {
			return await Promise.race([Promise.resolve(settling).then(() => true), late]);
		} finally {
			clearTimeout(timer);
		}
	}

	it.each(["waits out /pause", "waits for the slot"])(
		"the last holder's release ends its continuation that a busy provider slot keeps, and charges the cut spend first (continuation %s)",
		async where => {
			using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
			const harness = await createHarness(temp.path());
			const manager = SessionManager.inMemory(temp.path());
			const running = gate(0.5);
			const requests = loopThenPause();
			const slot = busySlotAfterPause();
			const wait = observeGateWait();
			const release = startSharpshooterScheduler({ ...harness, usageLedger: manager, costGate: () => running });
			try {
				await wait.parked;
				if (where === "waits for the slot") {
					agentPauseGate.resume();
					await slot.asked;
				}
				// The session closes: its release settles once the pass has charged what it spent to the journal, which
				// the session seals next.
				const ended = await settlesSoon(release());

				expect({
					ended,
					requests: requests.length,
					spent: Number(running.spent.toFixed(10)),
					journaled: journaled(manager),
				}).toEqual({ ended: true, requests: 1, spent: 0.6, journaled: [0.1] });
			} finally {
				wait.restore();
				agentPauseGate.resume();
				slot.restore();
				await release();
			}
		},
		30_000,
	);

	/**
	 * A session with Sharpshooter as its memory backend, once its scheduled pass waits for a busy provider slot: the
	 * backend's start holds the bank's timer, which ticks at once; the loop guard cuts the pass's first request, at
	 * $0.10; the continuation waits out `/pause`, then waits for the slot, which ends `endsAfterMs` after its signal
	 * aborts. `atSeal` lists what the session's journal holds at each seal of it.
	 */
	async function sessionWithPassInSlotWait(root: string, endsAfterMs: number) {
		const harness = await createHarness(root);
		fs.mkdirSync(harness.cwd, { recursive: true });
		const model = harness.modelRegistry.find(PROVIDER, MODEL_ID);
		if (!model) throw new Error("Expected the test model in the registry");
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const requests = loopThenPause();
		const slot = busySlotAfterPause(endsAfterMs);
		const atSeal: number[][] = [];
		const seal = sessionManager.seal.bind(sessionManager);
		vi.spyOn(sessionManager, "seal").mockImplementation(options => {
			atSeal.push(journaled(sessionManager));
			seal(options);
		});
		const wait = observeGateWait();
		let session: AgentSession | undefined;
		const close = async (): Promise<void> => {
			wait.restore();
			agentPauseGate.resume();
			slot.restore();
			await session?.dispose();
		};
		try {
			({ session } = await createAgentSession({
				cwd: harness.cwd,
				agentDir: harness.agentDir,
				sessionManager,
				authStorage: harness.modelRegistry.authStorage,
				modelRegistry: harness.modelRegistry,
				settings: Settings.isolated({
					"memory.backend": "sharpshooter",
					"sharpshooter.model": `${PROVIDER}/${MODEL_ID}`,
					"sharpshooter.intervalMinutes": 5,
					// The session's settings set the provider's limit as it starts: one request at a time.
					"providers.maxInFlightRequests": { [PROVIDER]: 1 },
					"compaction.enabled": false,
				}),
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			}));
			await wait.parked;
			agentPauseGate.resume();
			await slot.asked;
			return { session, requests, atSeal, close };
		} catch (error) {
			await close();
			throw error;
		}
	}

	it("a session's dispose seals its journal after its scheduled pass charged what it spent", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		// The busy slot's wait ends a second after the abort: a dispose that did not wait for the pass would seal first.
		const held = await sessionWithPassInSlotWait(temp.path(), 1_000);
		try {
			await held.session.dispose();

			expect({ requests: held.requests.length, firstSeal: held.atSeal[0] }).toEqual({
				requests: 1,
				firstSeal: [0.1],
			});
		} finally {
			await held.close();
		}
	}, 30_000);

	it("a session's dispose seals its journal after the pass of the hold a memory backend switch ended charged what it spent", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const held = await sessionWithPassInSlotWait(temp.path(), 1_000);
		try {
			// The user turns Sharpshooter off: the switch ends the session's hold, and the pass ends a second later.
			cfgMemoryBackend.override(held.session.settings, "off");
			await held.session.applyMemoryBackend();
			await held.session.dispose();

			expect({ requests: held.requests.length, firstSeal: held.atSeal[0] }).toEqual({
				requests: 1,
				firstSeal: [0.1],
			});
		} finally {
			await held.close();
		}
	}, 30_000);

	it("a holder's release ends its paused continuation while another holder of the bank stays", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const a = await createHarness(temp.path());
		const b: Harness = { ...a, sessionId: SESSION_B };
		const managerA = SessionManager.inMemory(temp.path());
		const gateA = gate(0.5);
		const gateB = gate(0.5);
		const requests = loopThenPause();
		const wait = observeGateWait();
		// A starts the bank's timer, which ticks at once for A; B joins and holds on after A goes.
		const releaseA = startSharpshooterScheduler({ ...a, usageLedger: managerA, costGate: () => gateA });
		const releaseB = startSharpshooterScheduler({ ...b, costGate: () => gateB });
		try {
			await wait.parked;
			const ended = await settlesSoon(releaseA());

			expect({
				ended,
				requests: requests.length,
				spentA: Number(gateA.spent.toFixed(10)),
				journaledA: journaled(managerA),
				spentB: gateB.spent,
			}).toEqual({ ended: true, requests: 1, spentA: 0.6, journaledA: [0.1], spentB: 0.5 });
		} finally {
			wait.restore();
			agentPauseGate.resume();
			await releaseA();
			await releaseB();
		}
	}, 30_000);

	// The file's last row: on a dispose that leaves the rejection unobserved, the test runner fails the row with an
	// unhandled error and ends it at once, while its teardown still runs, so no row may follow it.
	it("a dispose whose bound ends while it reaps leftover processes reports the pass it gave up on, with no unhandled rejection", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-cost-cap-");
		const held = await sessionWithPassInSlotWait(temp.path(), 1_000);
		const warn = vi.spyOn(logger, "warn");
		// The reap outlasts the dispose's 20 ms bound on its wait for the pass, which ends a second after its abort.
		const reap = vi.spyOn(LeftoverProcessTracker.prototype, "reap").mockImplementation(() => Bun.sleep(200));
		try {
			await held.session.dispose({ mnemopiConsolidateTimeoutMs: 20 });

			const reported = warn.mock.calls.some(([, context]) =>
				String((context as { error?: unknown } | undefined)?.error).includes(
					"Timed out waiting for Sharpshooter passes",
				),
			);
			expect(reported).toBe(true);
		} finally {
			reap.mockRestore();
			warn.mockRestore();
			await held.close();
		}
	}, 30_000);
});
