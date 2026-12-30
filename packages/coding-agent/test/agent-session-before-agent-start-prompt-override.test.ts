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
import { useSessionHarness } from "./helpers/agent-session-9";

const OVERRIDE = "OVERRIDE-SYSTEM-PROMPT-LIFEOS_ROUTE";
const REBUILT_BASE = "REBUILT-BASE-WITH-TOOL-CATALOG";
const h = useSessionHarness({ openai: "test-key" });

function createSession(
	rebuiltBase = "base",
	beforeAgentStart: () => Promise<{ systemPrompt?: string[] } | undefined> = async () => ({
		systemPrompt: [OVERRIDE],
	}),
	messages: AgentMessage[] = [],
) {
	const systemPrompts: string[][] = [];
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
			requested.resolve();
			return created.mock.stream(model, context, options);
		},
		settings: { "compaction.enabled": false, "todo.enabled": false },
		extensionRunner: {
			emitBeforeAgentStart: async (prompt: string, _images: unknown, _systemPrompt: string[], reason?: string) => {
				starts.push({ reason, prompt });
				return beforeAgentStart();
			},
			emit: async () => undefined,
			hasHandlers: () => false,
		} as unknown as ExtensionRunner,
		rebuildSystemPrompt: async () => ({ systemPrompt: [rebuiltBase] }),
	});
	/** Resolves at the next provider request: a turn a delivery wakes starts once the delivery window closes. */
	const nextRequest = (): Promise<void> => {
		requested = Promise.withResolvers<void>();
		return withTimeout(requested.promise, 8_000, "No turn started");
	};
	return { ...created, systemPrompts, starts, hookCalls: () => starts.length, nextRequest };
}

const WAKE = { reason: "wake", prompt: "" };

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
