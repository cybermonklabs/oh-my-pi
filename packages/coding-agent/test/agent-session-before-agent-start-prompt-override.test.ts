// A per-turn system prompt from `before_agent_start` must reach the provider for the turn it
// prepares and not leak past it: even when a base-prompt rebuild (compaction, memory promotion,
// tool refresh, MM-TTL refresh) lands in the prompt window (#7755), and for a turn that no prompt
// starts: an extension's or a peer's message, a background delivery, an agent's queued message, a resume.
import { describe, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";
import {
	answer,
	copiesIn,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	mockGatewayFetch,
} from "./helpers/anthropic-gateway";

const OVERRIDE = "OVERRIDE-SYSTEM-PROMPT-LIFEOS_ROUTE";
const REBUILT_BASE = "REBUILT-BASE-WITH-TOOL-CATALOG";
const h = useSessionHarness({ openai: "test-key" });

interface StartResult {
	systemPrompt?: string[];
	messages?: Array<{ customType: string; content: string; display: boolean }>;
}

function createSession(
	rebuiltBase = "base",
	beforeAgentStart: (reason: string) => Promise<StartResult | undefined> = async () => ({
		systemPrompt: [OVERRIDE],
	}),
	options: {
		messages?: AgentMessage[];
		/** Holds a request, given its messages as JSON, until the promise it returns settles. */
		holdRequest?: (messages: string) => Promise<void> | undefined;
	} = {},
) {
	const systemPrompts: string[][] = [];
	const requests: string[] = [];
	const starts: Array<{ reason: string; prompt: string }> = [];
	const created = h.create({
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
		messages: options.messages,
		streamFn: async (model, context, streamOptions) => {
			const messages = JSON.stringify(context.messages);
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			requests.push(messages);
			await options.holdRequest?.(messages);
			return created.mock.stream(model, context, streamOptions);
		},
		settings: { "compaction.enabled": false, "todo.enabled": false },
		extensionRunner: {
			emitBeforeAgentStart: async (prompt: string, _images: unknown, _systemPrompt: string[], reason = "prompt") => {
				starts.push({ reason, prompt });
				return beforeAgentStart(reason);
			},
			emit: async () => undefined,
			hasHandlers: (event: string) => event === "before_agent_start",
			sends: new ExtensionSendQueue(),
		} as unknown as ExtensionRunner,
		rebuildSystemPrompt: async () => ({ systemPrompt: [rebuiltBase] }),
	});
	return { ...created, systemPrompts, requests, starts };
}

it("forces a head fold only when the turn's override differs from the previous turn's", async () => {
	// Per-turn overrides, in order; `undefined` is a turn the hook leaves the prompt alone.
	const overrides = [[OVERRIDE], [OVERRIDE], ["OTHER-OVERRIDE"], undefined, undefined, [OVERRIDE]];
	let turn = 0;
	const { session } = createSession("base", async () => {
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

describe("a turn that no prompt starts", () => {
	const GUIDE = "Guide of an extension.";
	const CARD = { customType: "card", content: "card text", display: true };

	/** A delivery with no receipt, as an advisor note, an MCP notification or a late diagnostic is sent. */
	async function deliverNote(session: AgentSession): Promise<void> {
		session.yieldQueue.register<string>("note", {
			build: notes => ({
				role: "custom",
				customType: "card",
				content: notes.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		session.yieldQueue.enqueue("note", CARD.content);
	}

	interface Wake {
		label: string;
		messages?: AgentMessage[];
		start(session: AgentSession): Promise<unknown>;
		/** Whether an Esc during the preparation keeps the message in the transcript without a turn. */
		kept?: true;
		/** Its type in the transcript after a failed preparation. A background delivery reports that to its receipt. */
		keptOnFailure?: string;
	}
	const WAKES: Wake[] = [
		{
			label: "an extension's message",
			start: s => s.sendCustomMessage(CARD, { triggerTurn: true }),
			kept: true,
			keptOnFailure: "card",
		},
		{
			label: "an extension's aside",
			start: s => s.sendCustomMessage(CARD, { deliverAs: "aside", triggerTurn: true }),
			kept: true,
			keptOnFailure: "card",
		},
		{ label: "a background delivery", start: deliverNote, kept: true },
		{
			label: "a peer's message",
			start: s =>
				s.deliverIrcMessage({ id: "irc-1", from: "Peer", to: MAIN_AGENT_ID, body: "ping", ts: Date.now() }),
			keptOnFailure: "irc:incoming",
		},
		{ label: "an agent's queued steer", start: s => s.steer("carry on", undefined, { attribution: "agent" }) },
		{
			label: "the resume of an unanswered prompt",
			messages: [{ role: "user", content: "unanswered", timestamp: 1 }],
			start: s => s.resume(),
		},
	];
	const KEPT = WAKES.filter(wake => wake.kept);

	const customOf = (session: AgentSession, customType: string) =>
		session.messages.filter(message => message.role === "custom" && message.customType === customType);

	it.each(WAKES)(
		"is prepared as a wake when $label starts it, and the next prompt sends the same prompt bytes",
		async ({ messages, start }) => {
			const { session, starts, systemPrompts } = createSession(
				"base",
				async () => ({
					systemPrompt: ["base", GUIDE],
					messages: [{ customType: "prepared-context", content: "handler context", display: false }],
				}),
				{ messages },
			);
			await start(session);
			await session.waitForIdle();
			expect(starts).toEqual([{ reason: "wake", prompt: "" }]);
			expect(systemPrompts).toEqual([["base", GUIDE]]);
			expect(customOf(session, "prepared-context")).toHaveLength(0);
			const folds = session.forcedHeadSeq;

			await session.prompt("next");
			await session.waitForIdle();
			expect(starts.slice(1)).toEqual([{ reason: "prompt", prompt: "next" }]);
			expect(systemPrompts).toEqual([
				["base", GUIDE],
				["base", GUIDE],
			]);
			expect(customOf(session, "prepared-context")).toHaveLength(1);
			expect(session.forcedHeadSeq).toBe(folds);
		},
	);

	it.each(WAKES)("keeps its override from the next turn when $label starts it", async ({ messages, start }) => {
		const { session, systemPrompts } = createSession(
			"base",
			async reason => (reason === "wake" ? { systemPrompt: [OVERRIDE] } : undefined),
			{ messages },
		);
		await start(session);
		await session.waitForIdle();
		await session.prompt("next");
		await session.waitForIdle();
		expect(systemPrompts).toEqual([[OVERRIDE], ["base"]]);
	});

	/** Starts `wake` and runs `stop` while its preparation waits in the handler, whose late answer is an override. */
	async function stopInPreparation(wake: Wake, stop: (session: AgentSession) => Promise<unknown>) {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const created = createSession("base", async reason => {
			if (reason !== "wake") return undefined;
			entered.resolve();
			await release.promise;
			return { systemPrompt: [OVERRIDE] };
		});
		const { session } = created;
		const started = wake.start(session);
		// A turn that is not prepared goes out at once.
		await Promise.race([entered.promise, started.then(() => session.waitForIdle())]);
		const stopped = stop(session);
		release.resolve();
		await Promise.all([started, stopped]);
		await session.waitForIdle();
		return created;
	}

	it.each(KEPT)(
		"gives its override back and keeps the message when Esc ends the preparation $label asked for",
		async wake => {
			const { session, starts, systemPrompts } = await stopInPreparation(wake, s => s.abort());
			expect(systemPrompts).toEqual([]);
			expect(session.systemPrompt).toEqual(["base"]);
			expect(customOf(session, "card")).toMatchObject([{ content: CARD.content }]);

			await session.prompt("next");
			await session.waitForIdle();
			expect(systemPrompts).toEqual([["base"]]);
			expect(starts.map(start => start.reason)).toEqual(["wake", "prompt"]);
		},
	);

	it.each(KEPT)("does not start once a dispose ends the preparation $label asked for", async wake => {
		const { session, systemPrompts } = await stopInPreparation(wake, s => s.dispose());
		expect(systemPrompts).toEqual([]);
		expect(session.systemPrompt).toEqual(["base"]);
	});

	it.each(KEPT)(
		"does not start in the session that /new opens during the preparation $label asked for",
		async wake => {
			const { session, systemPrompts } = await stopInPreparation(wake, s => s.newSession());
			expect(systemPrompts).toEqual([]);
			expect(session.systemPrompt).toEqual(["base"]);
			expect(customOf(session, "card")).toEqual([]);

			await session.prompt("next");
			await session.waitForIdle();
			expect(systemPrompts).toEqual([["base"]]);
		},
	);

	it.each(WAKES.filter(wake => wake.keptOnFailure))(
		"leaves no override and keeps the message without a turn when the preparation $label asked for fails",
		async ({ start, keptOnFailure = "" }) => {
			const { session, systemPrompts } = createSession("base", async reason => {
				if (reason === "wake") throw new Error("The preparation failed.");
				return undefined;
			});
			await Promise.allSettled([start(session)]);
			await session.waitForIdle();
			expect(systemPrompts).toEqual([]);
			expect(session.systemPrompt).toEqual(["base"]);
			expect(customOf(session, keptOnFailure)).toHaveLength(1);

			await session.prompt("next");
			await session.waitForIdle();
			expect(systemPrompts).toEqual([["base"]]);
		},
	);

	it.each(KEPT)(
		"gives way to a run that starts during the preparation $label asked for: the run takes the message and keeps its prompt",
		async wake => {
			const decided = Promise.withResolvers<void>();
			const { session, agent, systemPrompts, requests, starts } = createSession(
				"base",
				async reason => {
					// Another run takes the agent meanwhile, as a scheduled continue can.
					if (reason === "wake") void agent.prompt("other work");
					return { systemPrompt: [OVERRIDE] };
				},
				// That run's request waits until the message has gone where it goes.
				{ holdRequest: messages => (messages.includes("other work") ? decided.promise : undefined) },
			);
			const flush = session.yieldQueue.flush.bind(session.yieldQueue);
			session.yieldQueue.flush = async mode => {
				await flush(mode);
				decided.resolve();
			};
			try {
				await wake.start(session);
				if (wake.start !== deliverNote) decided.resolve();
				await session.waitForIdle();
			} finally {
				decided.resolve();
			}
			expect(starts.map(start => start.reason)).toEqual(["wake"]);
			expect(systemPrompts).toEqual([["base"], ["base"]]);
			expect(requests[0]).not.toContain(CARD.content);
			expect(requests[1]).toContain(CARD.content);
		},
	);

	it("carries the addition when an extension's message starts the first turn of a resumed session, and reads the cache of the turns around it", async () => {
		const dir = TempDir.createSync("@pi-wake-resume-");
		h.defer(() => dir.removeSync());
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		h.defer(() => gateway.restore());
		const reasons: string[] = [];
		const open = async (sessionManager: SessionManager): Promise<AgentSession> => {
			const modelRegistry = new ModelRegistry(h.auth, dir.join("models.yml"));
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				sessionManager,
				authStorage: h.auth,
				modelRegistry,
				model: modelRegistry.find("anthropic", "claude-opus-5-5"),
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
				toolNames: ["read"],
				contextFiles: [],
				skills: [],
				extensions: [
					pi => {
						pi.on("before_agent_start", event => {
							reasons.push(event.reason);
							return { systemPrompt: [...event.systemPrompt, GUIDE] };
						});
					},
				],
			});
			h.defer(() => session.dispose());
			return session;
		};
		const first = await open(SessionManager.create(dir.path(), dir.join("sessions")));
		await first.prompt("First turn.");
		await first.waitForIdle();
		await first.sessionManager.flush();
		const file = first.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file to resume");
		await first.dispose();

		const resumed = await open(await SessionManager.open(file, dir.join("sessions")));
		await resumed.sendCustomMessage(CARD, { triggerTurn: true });
		await resumed.waitForIdle();
		await resumed.prompt("Second turn.");
		await resumed.waitForIdle();

		expect(reasons).toEqual(["prompt", "wake", "prompt"]);
		const [before, woken, prompted] = gateway.requests;
		if (!before || !woken || !prompted) throw new Error(`Expected 3 requests, got ${gateway.requests.length}`);
		expect(copiesIn(woken.system, GUIDE)).toBe(1);
		expect(firstPromptDifference(before, woken)).toBeUndefined();
		expect(firstPromptDifference(woken, prompted)).toBeUndefined();
	});
});

it("keeps the override of a run that starts while a withdrawn message's preparation ends", async () => {
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let hooks = 0;
	const { session, agent, systemPrompts } = createSession(REBUILT_BASE, async () => {
		if (++hooks > 1) return { systemPrompt: [OVERRIDE] };
		preparing.resolve();
		await release.promise;
		return undefined;
	});
	const sent = session.sendCustomMessage(
		{ customType: "relayed-user", content: "withdrawn", display: true, attribution: "user", tag: "bridge-msg-1" },
		{ triggerTurn: true },
	);
	await preparing.promise;
	expect(session.withdrawQueued(["bridge-msg-1"]).withdrawn).toHaveLength(1);
	await session.abort();
	// Runs right before the loop re-reads `state.systemPrompt` for the next prompt's request.
	agent.addBeforeModelCallHook(async () => {
		release.resolve();
		await sent;
		await session.proposeHeadRefresh();
	});

	await session.prompt("hello");
	await session.waitForIdle();
	expect(await sent).toBe(false);
	expect(systemPrompts).toEqual([[OVERRIDE]]);
});

it("keeps a run's override when a card is withdrawn while the card's own turn is prepared", async () => {
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let hooks = 0;
	const { session, agent, systemPrompts } = createSession(REBUILT_BASE, async () => {
		if (++hooks > 1) {
			preparing.resolve();
			await release.promise;
		}
		return { systemPrompt: [OVERRIDE] };
	});
	// Runs right before the loop re-reads `state.systemPrompt` for the running prompt's request.
	agent.addBeforeModelCallHook(async () => {
		await session.sendCustomMessage(
			{ customType: "relayed-user", content: "withdrawn", display: true, attribution: "user", tag: "bridge-msg-1" },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		await preparing.promise;
		expect(session.withdrawQueued(["bridge-msg-1"]).withdrawn).toHaveLength(1);
		release.resolve();
		await setImmediate();
		await session.proposeHeadRefresh();
	});

	await session.prompt("hello");
	await session.waitForIdle();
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
