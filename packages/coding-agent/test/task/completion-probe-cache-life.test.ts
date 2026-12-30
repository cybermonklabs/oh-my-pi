import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, Usage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type CompletionProbeOptions, startCompletionProbe } from "@oh-my-pi/pi-coding-agent/task/completion-probe";
import { TempDir } from "@oh-my-pi/pi-utils";

const MINUTE = 60_000;

/** A source file's worth of tool output: about 20,000 tokens. */
const LARGE_TOOL_OUTPUT = Array.from(
	{ length: 2_000 },
	(_, line) => `line ${line}: const value${line} = compute(${line});`,
).join("\n");

/** The agent's tool result for {@link LARGE_TOOL_OUTPUT}. */
function largeToolResult(): Message {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: LARGE_TOOL_OUTPUT }],
		isError: false,
		timestamp: Date.now(),
	};
}

function usage(cache: Partial<Pick<Usage, "input" | "cacheRead" | "cacheWrite" | "cttl">>): Usage {
	const input = cache.input ?? 10;
	return {
		input,
		output: 2,
		cacheRead: cache.cacheRead ?? 0,
		cacheWrite: cache.cacheWrite ?? 0,
		...(cache.cttl ? { cttl: cache.cttl } : {}),
		totalTokens: input + 2 + (cache.cacheRead ?? 0) + (cache.cacheWrite ?? 0),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function reply(target: Model, replyUsage: Usage, timestamp = Date.now()): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "working" }],
		api: target.api,
		provider: target.provider,
		model: target.id,
		usage: replyUsage,
		stopReason: "stop",
		timestamp,
	};
}

/** What a test session looks like when its probe schedule starts. */
interface ProbeScene {
	/** Messages the agent appended after its last request, such as that request's tool results. */
	after?: Message[];
	/** How long before the probe schedule starts the agent's last request was sent. */
	replyAgeMs?: number;
	/** Runs once the session exists, before the schedule starts. */
	prepare?: (session: AgentSession) => void;
	/** Answers each probe request; the default answers at once with an empty usage. */
	answer?: CompletionProbeAnswer;
}

type CompletionProbeAnswer = (
	options: Parameters<AgentSession["runEphemeralTurn"]>[0],
) => Promise<{ replyText: string; assistantMessage: AssistantMessage }>;

async function flushMicrotasks(): Promise<void> {
	for (let index = 0; index < 16; index++) await Promise.resolve();
}

describe("completion probe and the agent's prompt cache", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	/** Declares a five-minute lifetime (the bundled Anthropic catalog). */
	let declared: Model;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
		const anthropic = modelRegistry
			.getAll()
			.find(model => model.provider === "anthropic" && model.promptCache?.short === 300);
		if (!anthropic) throw new Error("Expected a bundled Anthropic model that declares a five-minute prompt cache");
		declared = anthropic;
	});

	afterAll(() => authStorage.close());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/**
	 * Starts a probe on a streaming session whose last request is `lastReply`, then advances the clock to each
	 * of `atMinutes` (minutes after the schedule starts) and returns how many probes had been sent by then.
	 */
	async function probesSent(
		target: Model,
		lastReply: Usage,
		atMinutes: number[],
		scene: ProbeScene = {},
	): Promise<number[]> {
		using tempDir = TempDir.createSync("@omp-completion-probe-cache-life-");
		const agentDir = path.join(tempDir.path(), "agent");
		await fs.mkdir(agentDir, { recursive: true });
		vi.useFakeTimers();
		const sessionManager = SessionManager.create(tempDir.path(), agentDir);
		sessionManager.appendMessage({ role: "user", content: "Do the task", timestamp: Date.now() });
		sessionManager.appendMessage(reply(target, lastReply, Date.now() - (scene.replyAgeMs ?? 0)));
		for (const message of scene.after ?? []) sessionManager.appendMessage(message);
		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: target,
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionManager.buildSessionContext().messages,
				},
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		scene.prepare?.(session);
		session.agent.state.isStreaming = true;
		const answer: CompletionProbeAnswer =
			scene.answer ??
			(async () => ({ replyText: '{"pct": 40, "stage": "reading"}', assistantMessage: reply(target, usage({})) }));
		const probe = vi
			.spyOn(session, "runEphemeralTurn")
			.mockImplementation(async options => ({ ...(await answer(options)), messages: [] }));
		const controller = new AbortController();
		const counts: number[] = [];
		const onEstimate: CompletionProbeOptions["onEstimate"] = () => {};
		try {
			startCompletionProbe({ session: () => session, signal: controller.signal, onEstimate });
			let now = 0;
			for (const minute of atMinutes) {
				vi.advanceTimersByTime((minute - now) * MINUTE);
				now = minute;
				await flushMicrotasks();
				counts.push(probe.mock.calls.length);
			}
		} finally {
			controller.abort();
			session.agent.state.isStreaming = false;
			vi.useRealTimers();
			await session.dispose();
			await sessionManager.close();
		}
		return counts;
	}

	const cachedFiveMinutes = () => usage({ cacheWrite: 40_000, cttl: { ephemeral5m: 40_000 } });

	it("sends no probe once the agent's cache entry has outlived its declared lifetime", async () => {
		// A probe past the entry's life wrote the whole context again for one line of progress.
		const counts = await probesSent(declared, cachedFiveMinutes(), [2, 7]);
		expect(counts).toEqual([1, 1]);
	});

	it("sends no probe when the agent's provider reported no cache use", async () => {
		// A provider that keeps no cache bills a probe's whole prompt as input every time.
		const counts = await probesSent(declared, usage({}), [2]);
		expect(counts).toEqual([0]);
	});

	it("sends no probe when the agent's own request left most of its prompt uncached", async () => {
		// The reply reports a read, but the conversation after the cached head is billed as input, and a probe
		// would pay for it again.
		const counts = await probesSent(
			declared,
			usage({ input: 30_000, cacheRead: 7_000, cacheWrite: 30, cttl: { ephemeral5m: 30 } }),
			[2],
		);
		expect(counts).toEqual([0]);
	});

	it("sends no probe when a large tool result after the agent's last request is not in the cache", async () => {
		// The agent's request cached its whole prompt, but the probe also sends the tool result that came back
		// after it: under 95% of the probe's prompt would be cache reads.
		expect(await probesSent(declared, cachedFiveMinutes(), [2], { after: [largeToolResult()] })).toEqual([0]);
		// Control: the same session without the tool result probes.
		expect(await probesSent(declared, cachedFiveMinutes(), [2])).toEqual([1]);
	});

	/** Puts a reply on the session as still streaming, sent `ageMs` before the schedule starts, reporting `usage`. */
	const streamingReply =
		(replyUsage: Usage, ageMs = 0) =>
		(session: AgentSession) => {
			session.agent.state.streamMessage = reply(declared, replyUsage, Date.now() - ageMs);
		};

	it("probes when the request still streaming its reply already cached a large tool result", async () => {
		// The agent's next request sent the tool result and cached it before its reply started: the probe reads
		// that request's entry, not the older one the last finished reply left.
		const inflightCached = usage({ cacheRead: 40_000, cacheWrite: 25_000, cttl: { ephemeral5m: 25_000 } });
		const after = [largeToolResult()];
		expect(
			await probesSent(declared, cachedFiveMinutes(), [2], { after, prepare: streamingReply(inflightCached) }),
		).toEqual([1]);
		// Control: the same request before its usage reports cache use.
		expect(
			await probesSent(declared, cachedFiveMinutes(), [2], { after, prepare: streamingReply(usage({})) }),
		).toEqual([0]);
	});

	it("counts the cache lifetime from the request still streaming its reply", async () => {
		// The last finished reply's entry ended 5 minutes after it was sent; the request still streaming read it
		// again a minute before the schedule started, so the probe due 2 minutes later reads a live entry.
		const replyAgeMs = 10 * MINUTE;
		const inflightRead = usage({ cacheRead: 40_000, cacheWrite: 10, cttl: { ephemeral5m: 10 } });
		expect(
			await probesSent(declared, cachedFiveMinutes(), [2], {
				replyAgeMs,
				prepare: streamingReply(inflightRead, MINUTE),
			}),
		).toEqual([1]);
		// Control: the same request before its usage reports cache use.
		expect(
			await probesSent(declared, cachedFiveMinutes(), [2], {
				replyAgeMs,
				prepare: streamingReply(usage({}), MINUTE),
			}),
		).toEqual([0]);
	});

	it("counts a reply that reports cache reads but no writes as caching its whole prompt", async () => {
		// OpenAI and Gemini report only what earlier requests cached: this request read 20,000 tokens and left
		// all 40,000 in the cache.
		expect(await probesSent(declared, usage({ input: 20_000, cacheRead: 20_000 }), [2])).toEqual([1]);
		// Control: a provider that reports writes and wrote almost nothing left the rest uncached.
		expect(
			await probesSent(
				declared,
				usage({ input: 20_000, cacheRead: 20_000, cacheWrite: 10, cttl: { ephemeral5m: 10 } }),
				[2],
			),
		).toEqual([0]);
	});

	it.each([
		{ name: "text", content: [{ type: "text", text: LARGE_TOOL_OUTPUT }], probes: 0 },
		{ name: "unsigned Claude thinking", content: [{ type: "thinking", thinking: LARGE_TOOL_OUTPUT }], probes: 1 },
		{
			name: "signed thinking",
			content: [{ type: "thinking", thinking: LARGE_TOOL_OUTPUT, thinkingSignature: "signature" }],
			probes: 0,
		},
		{
			name: "tool-call arguments",
			content: [{ type: "toolCall", id: "streaming-call", name: "write", arguments: { input: LARGE_TOOL_OUTPUT } }],
			probes: 1,
		},
	] satisfies { name: string; content: AssistantMessage["content"]; probes: number }[])(
		"counts only the streaming blocks the side request preserves: $name",
		async ({ content, probes }) => {
			const counts = await probesSent(declared, cachedFiveMinutes(), [2], {
				prepare: session => {
					session.agent.state.streamMessage = { ...reply(declared, usage({})), content };
				},
			});
			expect(counts).toEqual([probes]);
		},
	);

	it.each([
		{ beforeEnd: 31, probes: [1] },
		{ beforeEnd: 30, probes: [0] },
		{ beforeEnd: 29, probes: [0] },
	])("a probe due $beforeEnd s before the entry ends gives probes $probes", async ({ beforeEnd, probes }) => {
		// A probe still waits for its provider slot and builds its request after the check: none goes out in the
		// last 30 seconds of the entry's life. The first probe falls 2 minutes after the schedule starts.
		const replyAgeMs = 5 * MINUTE - beforeEnd * 1_000 - 2 * MINUTE;
		expect(await probesSent(declared, cachedFiveMinutes(), [2], { replyAgeMs })).toEqual([...probes]);
	});

	it("measured: probe requests and cache writes while the agent waits on one long tool call", async () => {
		// The agent's last request cached its 40,000-token prompt for five minutes; then one tool call runs for
		// 107 minutes, so the agent sends nothing and the probe schedule (2, 7, 17, 47, 107 minutes) runs alone.
		// The provider below keeps the entry five minutes from its last touch, as the declared lifetime says: a
		// probe inside that window reads the prompt, a later one writes all of it again.
		const promptTokens = 40_000;
		const start = Date.now();
		let liveUntil = start + 5 * MINUTE;
		let cacheWrite = 0;
		let cacheRead = 0;
		const answer: CompletionProbeAnswer = async options => {
			const now = Date.now();
			const warm = now < liveUntil;
			const probeUsage = warm
				? usage({ cacheRead: promptTokens, cttl: undefined })
				: usage({ cacheWrite: promptTokens, cttl: { ephemeral5m: promptTokens } });
			if (warm) cacheRead += promptTokens;
			else cacheWrite += promptTokens;
			liveUntil = now + 5 * MINUTE;
			const message = reply(declared, probeUsage, now);
			options.onUsage?.(message);
			return { replyText: '{"pct": 40, "stage": "waiting"}', assistantMessage: message };
		};
		const counts = await probesSent(declared, cachedFiveMinutes(), [2, 7, 17, 47, 107], { answer });
		const probes = counts.at(-1) ?? 0;
		console.log(
			`MEASURED probes=${probes} probeCacheWriteTokens=${cacheWrite} probeCacheReadTokens=${cacheRead} counts=${JSON.stringify(counts)}`,
		);
		// Only the first probe reads a live entry; every later one would write the whole prompt again.
		expect(counts).toEqual([1, 1, 1, 1, 1]);
		expect(cacheWrite).toBe(0);
	});
});
