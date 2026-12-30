// A per-turn system prompt from `before_agent_start` must reach the provider for the turn it
// prepares and not leak past it: even when a base-prompt rebuild (compaction, memory promotion,
// tool refresh, MM-TTL refresh) lands in the prompt window (#7755), and for every turn a message
// starts rather than a prompt (`reason: "wake"`): an idle `sendCustomMessage(..., { triggerTurn: true })`,
// an IRC wake, a background result, and a continuation after its turn ended.
import { expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useSessionHarness } from "./helpers/agent-session-9";

const OVERRIDE = "OVERRIDE-SYSTEM-PROMPT-LIFEOS_ROUTE";
const REBUILT_BASE = "REBUILT-BASE-WITH-TOOL-CATALOG";
const h = useSessionHarness({ openai: "test-key" });

function createSession(
	rebuiltBase: string | (() => string) = "base",
	beforeAgentStart: (reason: string | undefined) => Promise<{ systemPrompt?: string[] } | undefined> = async () => ({
		systemPrompt: [OVERRIDE],
	}),
	messages: AgentMessage[] = [],
	settings: Record<string, unknown> = {},
) {
	const systemPrompts: string[][] = [];
	/** Each provider request's messages, serialized. */
	const requests: string[] = [];
	const starts: Array<{ reason: string | undefined; prompt: string }> = [];
	let requested = Promise.withResolvers<void>();
	const created = h.create({
		messages,
		model: buildModel({
			id: "mock",
			name: "mock",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		}),
		systemPrompt: ["base"],
		streamFn: (model, context, options) => {
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			requests.push(JSON.stringify(context.messages));
			requested.resolve();
			return created.mock.stream(model, context, options);
		},
		settings: { "compaction.enabled": false, "todo.enabled": false, ...settings },
		extensionRunner: {
			emitBeforeAgentStart: async (prompt: string, _images: unknown, _systemPrompt: string[], reason?: string) => {
				starts.push({ reason, prompt });
				return beforeAgentStart(reason);
			},
			emit: async () => undefined,
			hasHandlers: () => false,
		} as unknown as ExtensionRunner,
		rebuildSystemPrompt: async () => ({
			systemPrompt: [typeof rebuiltBase === "function" ? rebuiltBase() : rebuiltBase],
		}),
	});
	/** Resolves at the next provider request: a turn a delivery wakes starts once the delivery window closes. */
	const nextRequest = (): Promise<void> => {
		requested = Promise.withResolvers<void>();
		return withTimeout(requested.promise, 8_000, "No turn started");
	};
	return { ...created, systemPrompts, requests, starts, hookCalls: () => starts.length, nextRequest };
}

const WAKE = { reason: "wake", prompt: "" };
const PROMPT_OVERRIDE = "PROMPT-OVERRIDE";
const RETRY = { "retry.baseDelayMs": 5, "retry.maxRetries": 1, "retry.modelFallback": false };
const CONNECT_ERROR = "Unable to connect. Is the computer able to access the url?";

function registerTestResult(session: AgentSession): void {
	session.yieldQueue.register<string>("test-result", {
		build: results => ({
			role: "custom",
			customType: "test-result",
			content: results.join("\n"),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		}),
	});
}

function testResults(session: AgentSession): AgentMessage[] {
	return session.messages.filter(m => m.role === "custom" && m.customType === "test-result");
}

it("forces a head fold only when the turn's override differs from the previous turn's", async () => {
	// Per-turn overrides, in order; `undefined` is a turn the hook leaves the prompt alone.
	const overrides = [[OVERRIDE], [OVERRIDE], ["OTHER-OVERRIDE"], undefined, undefined, [OVERRIDE]];
	let turn = 0;
	const { session, starts } = createSession("base", async () => {
		const systemPrompt = overrides[turn++];
		return systemPrompt && { systemPrompt };
	});
	const bumps: boolean[] = [];
	for (let index = 0; index < overrides.length; index++) {
		const before = session.forcedHeadSeq;
		await session.prompt(`turn ${index}`);
		await session.waitForIdle();
		bumps.push(session.forcedHeadSeq > before);
	}
	// Appearing, changing, disappearing, and reappearing move the prefix; a repeat does not.
	expect(bumps).toEqual([true, false, true, true, false, true]);
	// A prompt's run is prepared once, as a prompt: no wake prepares it again.
	expect(starts.map(start => start.reason ?? "prompt")).toEqual(overrides.map(() => "prompt"));
});

it("keeps the override when a base rebuild fires in the prompt window", async () => {
	const { session, agent, systemPrompts } = createSession(REBUILT_BASE);
	// beforeModelCall runs right before the loop re-reads `state.systemPrompt` for the request.
	let fired = false;
	agent.addBeforeModelCallHook(async () => {
		if (fired) return;
		fired = true;
		await session.proposeHeadRefresh();
	});

	await session.prompt("hello");
	await session.waitForIdle();

	expect(systemPrompts).toEqual([[OVERRIDE]]);
});

it.each([
	{ label: "a prompt", start: (s: AgentSession) => s.prompt("hello") },
	{
		label: "a user-attributed triggered custom message",
		start: (s: AgentSession) =>
			s.sendCustomMessage(
				{ customType: "relayed-user", content: "hello", display: true, attribution: "user" },
				{ triggerTurn: true },
			),
	},
])("applies the override to the turn $label starts, then falls back to the rebuilt base", async ({ start }) => {
	const { session, systemPrompts } = createSession(REBUILT_BASE);
	await start(session);
	await session.waitForIdle();

	expect(systemPrompts).toEqual([[OVERRIDE]]);
	await session.proposeHeadRefresh();
	expect(session.systemPrompt).toEqual([REBUILT_BASE]);
});

// Upstream left this wake unprepared, so it ran on the base prompt. Every run start asks before_agent_start here.
it("prepares an agent-attributed triggered wake with the extensions' system prompt", async () => {
	const { session, systemPrompts, starts } = createSession();
	await session.sendCustomMessage({ customType: "wake", content: "job done", display: true }, { triggerTurn: true });
	await session.waitForIdle();

	expect(starts).toEqual([WAKE]);
	expect(systemPrompts).toEqual([[OVERRIDE]]);
	// The wake's override lives only for its turn: a later rebuild falls back to the base.
	await session.proposeHeadRefresh();
	expect(session.systemPrompt).toEqual(["base"]);
});

it("prepares the turn an IRC wake starts", async () => {
	const { session, systemPrompts, starts, nextRequest } = createSession();
	const requested = nextRequest();
	await session.deliverIrcMessage({
		id: "wake-1",
		from: "Peer",
		to: MAIN_AGENT_ID,
		body: "Check the run.",
		ts: Date.now(),
	});
	await requested;
	await session.waitForIdle();

	expect(starts).toEqual([WAKE]);
	expect(systemPrompts).toEqual([[OVERRIDE]]);
});

it("asks no hook for an IRC wake that the client defers to its next turn", async () => {
	const { session, systemPrompts, starts } = createSession();
	session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
	await session.deliverIrcMessage({
		id: "wake-deferred",
		from: "Peer",
		to: MAIN_AGENT_ID,
		body: "Check the run.",
		ts: Date.now(),
	});
	// The wake settles in a few tasks; a hook it asked would have been asked by now.
	await Bun.sleep(100);
	await session.waitForIdle();

	expect(starts).toEqual([]);
	expect(systemPrompts).toEqual([]);
});

it("prepares the turn a background result starts", async () => {
	const { session, systemPrompts, starts, nextRequest } = createSession();
	session.yieldQueue.register<string>("test-result", {
		build: results => ({
			role: "custom",
			customType: "test-result",
			content: results.join("\n"),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		}),
	});
	const requested = nextRequest();
	const delivered = session.yieldQueue.enqueueWithReceipt("test-result", "build passed");
	await requested;
	await delivered;
	await session.waitForIdle();

	expect(starts).toEqual([WAKE]);
	expect(systemPrompts).toEqual([[OVERRIDE]]);
	expect(session.messages.some(m => m.role === "custom" && m.customType === "test-result")).toBe(true);
});

it("prepares a continuation whose turn ended, as a resume after a restart", async () => {
	const unanswered: AgentMessage = { role: "user", content: "Finish the report.", timestamp: Date.now() };
	const { session, systemPrompts, starts, nextRequest } = createSession("base", undefined, [unanswered]);
	const requested = nextRequest();
	await session.resume();
	await requested;
	await session.waitForIdle();

	expect(starts).toEqual([WAKE]);
	expect(systemPrompts).toEqual([[OVERRIDE]]);
});

it("keeps a triggered message without a turn when abort cancels its preparation", async () => {
	const hookEntered = Promise.withResolvers<void>();
	const { session, systemPrompts } = createSession("base", async () => {
		hookEntered.resolve();
		await Bun.sleep(50);
		return { systemPrompt: [OVERRIDE] };
	});

	const sent = session.sendCustomMessage(
		{ customType: "relayed-user", content: "kept", display: true, attribution: "user" },
		{ triggerTurn: true },
	);
	await hookEntered.promise;
	await session.abort();
	await sent;
	await session.waitForIdle();

	expect(systemPrompts).toEqual([]);
	expect(session.messages.filter(m => m.role === "custom" && m.customType === "relayed-user")).toEqual([
		expect.objectContaining({ content: "kept" }),
	]);
});

it("holds a prompt submitted while a background result prepares its turn until that turn ends", async () => {
	const wakeEntered = Promise.withResolvers<void>();
	const wakeGate = Promise.withResolvers<void>();
	const promptGate = Promise.withResolvers<void>();
	const { session, agent, systemPrompts, starts } = createSession(REBUILT_BASE, async reason => {
		if (reason === "wake") {
			wakeEntered.resolve();
			await wakeGate.promise;
			return { systemPrompt: [OVERRIDE] };
		}
		await promptGate.promise;
		return { systemPrompt: [PROMPT_OVERRIDE] };
	});
	// The prompt's preparation, if it is under way, ends in the wake turn's request window: after the wake committed.
	let firstCall = true;
	agent.addBeforeModelCallHook(async () => {
		if (!firstCall) return;
		firstCall = false;
		promptGate.resolve();
		await Bun.sleep(50);
	});
	registerTestResult(session);
	const delivered = session.yieldQueue.enqueueWithReceipt("test-result", "build passed");
	await withTimeout(wakeEntered.promise, 8_000, "No wake preparation");
	const prompted = session.prompt("hello");
	await Bun.sleep(20);
	wakeGate.resolve();
	await delivered;
	await prompted;
	await session.waitForIdle();

	// The wake turn keeps its own override, and the prompt's turn keeps the prompt's: the wake turn's end does not clear it.
	expect(systemPrompts).toEqual([[OVERRIDE], [PROMPT_OVERRIDE]]);
	expect(starts.map(start => start.reason ?? "prompt")).toEqual(["wake", "prompt"]);
});

it("prepares a continuation's first request when a queued agent message waits behind it", async () => {
	const unanswered: AgentMessage = { role: "user", content: "Finish the report.", timestamp: Date.now() };
	const { session, agent, systemPrompts, starts, nextRequest } = createSession("base", undefined, [unanswered]);
	agent.followUp({
		role: "custom",
		customType: "note",
		content: "A note for later.",
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	});
	const requested = nextRequest();
	await session.resume();
	await requested;
	await session.waitForIdle();

	expect(systemPrompts[0]).toEqual([OVERRIDE]);
	expect(starts).toEqual([WAKE]);
	expect(systemPrompts.every(prompt => prompt.length === 1 && prompt[0] === OVERRIDE)).toBe(true);
});

it("asks the hook once, for the steer, when a continuation runs a resumed tail's tool calls before it", async () => {
	const toolTail = createAssistantMessage("");
	toolTail.content = [{ type: "toolCall", id: "unfinished", name: "missing_tool", arguments: {} }];
	toolTail.stopReason = "toolUse";
	const started: AgentMessage = { role: "user", content: "Start the task.", timestamp: 1 };
	const { session, systemPrompts, starts, nextRequest } = createSession("base", undefined, [started, toolTail]);
	const requested = nextRequest();
	await session.steer("Use the new plan.");
	await requested;
	await session.waitForIdle();

	// The loop polls the steer before its first model call, so the steer's preparation governs the run.
	expect(starts.map(start => start.reason ?? "prompt")).toEqual(["prompt"]);
	expect(systemPrompts[0]).toEqual([OVERRIDE]);
});

it("asks the hook once for a background result's turn that a provider retry repeats", async () => {
	const { session, mock, systemPrompts, starts, nextRequest } = createSession("base", undefined, [], RETRY);
	registerTestResult(session);
	mock.push({ throw: CONNECT_ERROR });
	const requested = nextRequest();
	const delivered = session.yieldQueue.enqueueWithReceipt("test-result", "build passed");
	await requested;
	await delivered;
	await session.waitForIdle();

	expect(systemPrompts).toEqual([[OVERRIDE], [OVERRIDE]]);
	expect(starts).toEqual([WAKE]);
});

it("asks the hook once for a continuation's run that a provider retry repeats", async () => {
	const unanswered: AgentMessage = { role: "user", content: "Finish the report.", timestamp: Date.now() };
	const { session, mock, systemPrompts, starts, nextRequest } = createSession("base", undefined, [unanswered], RETRY);
	mock.push({ throw: CONNECT_ERROR });
	const requested = nextRequest();
	await session.resume();
	await requested;
	await session.waitForIdle();

	expect(systemPrompts).toEqual([[OVERRIDE], [OVERRIDE]]);
	expect(starts).toEqual([WAKE]);
});

it("keeps a background result once, without a turn, when its preparation throws", async () => {
	const { session, systemPrompts } = createSession("base", async reason => {
		if (reason === "wake") throw new Error("hook failed");
		return { systemPrompt: [OVERRIDE] };
	});
	registerTestResult(session);
	const delivered = session.yieldQueue.enqueueWithReceipt("test-result", "build passed");
	// The receipt settles: the delivery is in the transcript, so it is not delivered again.
	await withTimeout(delivered, 8_000, "No receipt");
	await session.waitForIdle();

	expect(systemPrompts).toEqual([]);
	expect(testResults(session)).toHaveLength(1);
});

it("rejects a background result's receipt when its preparation throws after the session is disposed", async () => {
	let target: AgentSession | undefined;
	const { session, systemPrompts } = createSession("base", async reason => {
		if (reason === "wake") {
			// The dispose marks the session disposed before its first await.
			void target?.dispose();
			throw new Error("hook failed after dispose");
		}
		return { systemPrompt: [OVERRIDE] };
	});
	target = session;
	registerTestResult(session);
	const delivered = session.yieldQueue.enqueueWithReceipt("test-result", "build passed");
	// The session that would have kept the result is gone, so the receipt does not report it delivered.
	await expect(withTimeout(delivered, 8_000, "No receipt")).rejects.toThrow(
		"Session disposed before the records reached it",
	);

	expect(systemPrompts).toEqual([]);
	expect(testResults(session)).toHaveLength(0);
});

it.each([
	{
		label: "its hook throws",
		fail: async (_session: AgentSession) => {
			throw new Error("hook failed");
		},
	},
	{
		label: "the base prompt changes at every attempt",
		fail: async (session: AgentSession) => {
			await session.proposeHeadRefresh();
		},
	},
])(
	"delivers a queued batch of agent messages unprepared, and drains the next one, when its preparation fails as $label",
	async ({ fail }) => {
		let rebuilds = 0;
		let failing = false;
		const { session, agent, systemPrompts, nextRequest } = createSession(
			() => `base-${rebuilds++}`,
			async reason => {
				if (reason === "wake" && failing) await fail(session);
				return { systemPrompt: [OVERRIDE] };
			},
		);
		await session.prompt("Start.");
		await session.waitForIdle();
		failing = true;
		for (const content of ["first note", "second note"]) {
			agent.followUp({
				role: "custom",
				customType: "note",
				content,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
			const requested = nextRequest();
			// The pause's end drains the queue, as a mode exit does.
			await session.withQueueDrainPaused(async () => {});
			await requested;
			await session.waitForIdle();
		}

		// Each batch starts a turn of its own, as an unprepared batch did before wakes were prepared.
		expect(systemPrompts).toHaveLength(3);
		expect(
			session.messages.flatMap(m => (m.role === "custom" && m.customType === "note" ? [m.content] : [])),
		).toEqual(["first note", "second note"]);
	},
);

it("settles a background result's receipt when its own turn takes it, after a run that started during the preparation", async () => {
	const wakeEntered = Promise.withResolvers<void>();
	const wakeGate = Promise.withResolvers<void>();
	const streamGate = Promise.withResolvers<void>();
	let wakes = 0;
	const { session, agent, systemPrompts, requests, starts } = createSession("base", async reason => {
		if (reason === "wake" && wakes++ === 0) {
			wakeEntered.resolve();
			await wakeGate.promise;
		}
		return { systemPrompt: [OVERRIDE] };
	});
	registerTestResult(session);
	const carries = (request: string): boolean => request.includes("build passed");
	let carriedAtReceipt: boolean[] | undefined;
	const delivered = session.yieldQueue.enqueueWithReceipt("test-result", "build passed").then(() => {
		carriedAtReceipt = requests.map(carries);
	});
	await withTimeout(wakeEntered.promise, 8_000, "No wake preparation");
	agent.addBeforeModelCallHook(async () => {
		await streamGate.promise;
	});
	// A run that claims the agent past the delivery's bracket, as a scheduled continuation does.
	const direct = agent.prompt({ role: "user", content: "direct", timestamp: Date.now() });
	wakeGate.resolve();
	await Bun.sleep(20);
	streamGate.resolve();
	await direct;
	await delivered;
	await session.waitForIdle();

	// The receipt settles as the deliveries' own turn takes them (the agent loop commits them before its request):
	// after the other run's request, which does not carry them.
	expect(carriedAtReceipt).toEqual([false]);
	expect(requests.map(carries)).toEqual([false, true]);
	expect(testResults(session)).toHaveLength(1);
	expect(starts).toEqual([WAKE, WAKE]);
	expect(systemPrompts.at(-1)).toEqual([OVERRIDE]);
});

it("asks no hook for a run a synthetic follow-up starts, nor for agent messages that join it", async () => {
	const firstCall = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session, agent, systemPrompts, starts } = createSession();
	let calls = 0;
	agent.addBeforeModelCallHook(async () => {
		if (calls++ > 0) return;
		firstCall.resolve();
		await release.promise;
	});
	await session.followUp("Carry on with the plan.", undefined, { synthetic: true });
	await withTimeout(firstCall.promise, 8_000, "No turn started");
	agent.steer({
		role: "custom",
		customType: "note",
		content: "A note for this run.",
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	});
	release.resolve();
	await session.waitForIdle();

	// The run keeps the prompt the agent holds, also for the agent message the loop takes inside it.
	expect(starts).toEqual([]);
	expect(systemPrompts).toEqual([["base"], ["base"]]);
});
