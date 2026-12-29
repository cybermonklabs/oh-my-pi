/**
 * Sharpshooter's consolidation pass sends the bank's queued deltas to a model on a timer, outside any agent loop, and
 * spends the money of the session it works for. The pass reads that session's cost gate as each attempt is
 * dispatched (`CostCapError`, nothing sent, no retry) and charges what it cost. The bank's shared scheduler works for
 * the oldest session still holding it, with that session's id and cap: a capped holder's tick starts no pass, and
 * once it is released the next holder's tick sends.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AssistantMessage, clearCustomApis, registerCustomApi, type ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import * as consolidate from "@oh-my-pi/pi-coding-agent/sharpshooter/consolidate";
import { sharpshooterBankDir } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import * as queue from "@oh-my-pi/pi-coding-agent/sharpshooter/queue";
import { startSharpshooterScheduler } from "@oh-my-pi/pi-coding-agent/sharpshooter/scheduler";
import type { SharpshooterDelta } from "@oh-my-pi/pi-coding-agent/sharpshooter/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const API = "test-sharpshooter-cost-cap";
const PROVIDER = "sharpshooter-cost-cap";
const MODEL_ID = "sharpshooter-cost-cap-model";
const SESSION_A = "01900000-0000-7000-8000-00000000000a";
const SESSION_B = "01900000-0000-7000-8000-00000000000b";
/** What one consolidation pass costs. */
const PASS_COST = 0.25;

interface Harness {
	agentDir: string;
	cwd: string;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionId: string;
}

/** A bank under `root` with one queued delta, whose consolidation model is a keyless test model on {@link API}. */
async function createHarness(root: string): Promise<Harness> {
	const modelRegistry = new ModelRegistry(createInMemoryAuthStorage(), path.join(root, "models.yml"));
	modelRegistry.registerProvider(PROVIDER, {
		api: API,
		baseUrl: "http://127.0.0.1:9/v1",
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
 * one `replace_memory_files` call holding the three memory files, costing {@link PASS_COST}. It is reached only
 * through pi-ai's dispatch, after the request's holds.
 */
function mockModelApi(): Array<{ sessionId: string | undefined }> {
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
		const stateFile = path.join(sharpshooterBankDir(a.agentDir, a.cwd), "state.json");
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
});
