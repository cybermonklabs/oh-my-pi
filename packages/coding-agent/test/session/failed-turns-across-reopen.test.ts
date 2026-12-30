/**
 * A failed or stopped turn is kept or dropped after a rebuild of the context exactly as it was live. Each row runs a
 * session on a gateway, disposes it, opens another one from the same file, and compares the requests they send.
 */
import { type } from "@oh-my-pi/omptype";
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-render-helpers";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	streamedAnswer,
	textOf,
	toolResultOf,
	withoutCacheControl,
} from "../helpers/anthropic-gateway";

const TIMEOUT = 60_000;
const PROBE = "probe_result";
const PARTIAL = "Partial answer before the stream failed";
const SECRET = "plain-secret-token-9876543210";

type Step = (session: AgentSession, requests: MessagesRequest[]) => Promise<void>;

interface Scenario {
	/** The gateway's reply to its `turn`th request, 1-based; an ordinary answer where it gives none. */
	reply: (turn: number) => Response | undefined;
	/** Runs in the first session. */
	live: Step;
	/** Runs in a session opened from the first one's file, after that one is disposed. */
	reopened?: Step;
	settings?: Record<string, unknown>;
	toolNames?: string[];
	extensions?: ExtensionFactory[];
	rules?: Rule[];
	secrets?: boolean;
	/** Serve the on-demand compaction of the Bedrock Messages route. */
	nativeCompaction?: boolean;
}

async function run(scenario: Scenario): Promise<void> {
	using dir = TempDir.createSync("@pi-failed-turns-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	if (scenario.secrets) {
		await fs.mkdir(dir.join(".omp"), { recursive: true });
		await Bun.write(dir.join(".omp", "secrets.yml"), `- type: plain\n  content: ${SECRET}\n`);
	}
	const authStorage = createInMemoryAuthStorage();
	const { requests, restore } = mockGatewayFetch(
		turn => scenario.reply(turn) ?? answer(turn, { cacheWriteTokens: 100 }),
	);
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model || !isAnthropicMessagesModel(model)) throw new Error("Expected the gateway's claude-opus-5-5");
		if (scenario.nativeCompaction) model.compat = { ...model.compat, bedrockMessagesApi: true };
		const runIn = async (sessionManager: SessionManager, step: Step) => {
			const { session } = await createAgentSession({
				...gatewaySessionOptions(dir),
				sessionManager,
				authStorage,
				modelRegistry,
				model,
				settings: Settings.isolated({
					"providers.cacheRetention": "long",
					"retry.enabled": false,
					"compaction.enabled": false,
					"todo.enabled": false,
					"secrets.enabled": scenario.secrets === true,
					...scenario.settings,
				}),
				toolNames: scenario.toolNames ?? [PROBE],
				customTools: [
					{
						name: PROBE,
						label: PROBE,
						description: "Return the fixture's tool result",
						parameters: type({}),
						execute: async () => ({
							content: [{ type: "text" as const, text: "Probe result." }],
							details: undefined,
						}),
					},
				],
				contextFiles: [],
				skills: [],
				extensions: scenario.extensions,
				rules: scenario.rules,
			});
			try {
				await step(session, requests);
			} finally {
				await session.dispose();
			}
		};
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		await runIn(manager, scenario.live);
		if (!scenario.reopened) return;
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session to reopen");
		await runIn(await SessionManager.open(sessionFile), scenario.reopened);
	} finally {
		restore();
		authStorage.close();
	}
}

/**
 * The request `act` ends with after `live`, once in the same session and once in a reopened one. `body` is the whole
 * request without its cache breakpoints, its directory and its session id, which the two sessions do not share.
 */
async function liveAndReopened(
	{ live, ...scenario }: Omit<Scenario, "reopened">,
	act: Step,
): Promise<Record<"live" | "reopened", { request: MessagesRequest; body: unknown }>> {
	const capture = async (reopen: boolean) => {
		let request: MessagesRequest | undefined;
		let cwd = "";
		const last: Step = async (session, requests) => {
			await act(session, requests);
			cwd = session.sessionManager.getCwd();
			request = requests.at(-1);
		};
		await run({
			...scenario,
			live: async (session, requests) => {
				await live(session, requests);
				if (!reopen) await last(session, requests);
			},
			reopened: reopen ? last : undefined,
		});
		if (!request) throw new Error("Expected a request");
		return {
			request,
			body: JSON.parse(withoutCacheControl({ ...request, metadata: undefined }).replaceAll(cwd, "<cwd>")),
		};
	};
	return { live: await capture(false), reopened: await capture(true) };
}

/** `later` reads all of `earlier`'s prompt from the cache; a failure names the first byte at which it stops. */
function expectContinues(earlier: MessagesRequest | undefined, later: MessagesRequest | undefined): void {
	if (!earlier || !later) throw new Error("Expected both requests");
	expect({
		continues: continuesCachedPrompt(earlier, later),
		difference: firstPromptDifference(earlier, later),
	}).toEqual({ continues: true, difference: undefined });
}

/** Prompts the reopened session, whose request must continue the last one the live session sent. */
function continuesLive(check?: (request: MessagesRequest) => void): Step {
	return async (session, requests) => {
		const before = requests.at(-1);
		const sent = requests.length;
		await session.prompt("Continue after reopen");
		expect(requests).toHaveLength(sent + 1);
		expectContinues(before, requests.at(-1));
		check?.(requests.at(-1)!);
	};
}

const retry: Step = async session => {
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
};

/** The text of the replies `request` carries; a rule's injection quotes the text it interrupted elsewhere. */
function repliesOf(request: MessagesRequest): string {
	return textOf(request.messages.filter(message => message.role === "assistant"));
}

/** The data of the `retry-replaced-turn` entries on the session's branch. */
function marks(session: AgentSession): unknown[] {
	return session.sessionManager
		.getBranch()
		.flatMap(entry => (entry.type === "custom" && entry.customType === "retry-replaced-turn" ? [entry.data] : []));
}

function eventStream(turn: number, events: { type: string; [key: string]: unknown }[], open = false): Response {
	const start = {
		type: "message_start",
		message: {
			id: `msg_${turn}`,
			type: "message",
			role: "assistant",
			content: [],
			model: "claude-opus-5-5",
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
		},
	};
	const bytes = new TextEncoder().encode(
		[start, ...events].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
	);
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			if (!open) controller.close();
		},
	});
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textBlock(text: string): { type: string; [key: string]: unknown }[] {
	return [
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
	];
}

function toolBlock(index: number, id: string, name: string): { type: string; [key: string]: unknown }[] {
	return [
		{ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } },
		{ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "{}" } },
		{ type: "content_block_stop", index },
	];
}

/** A reply that streams `text` and then fails with `error`. */
function failsAfter(
	turn: number,
	text = PARTIAL,
	error = { type: "overloaded_error", message: "Overloaded" },
): Response {
	return eventStream(turn, [...textBlock(text), { type: "error", error }]);
}

/** A reply that streams the probe call `toolUseId` whole and then fails, so the call never runs. */
function failsAtTool(turn: number, toolUseId: string): Response {
	return eventStream(turn, [
		...toolBlock(0, toolUseId, PROBE),
		{
			type: "message_delta",
			delta: { stop_reason: "tool_use", stop_sequence: null },
			usage: { output_tokens: 3 },
		},
		{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
	]);
}

/** A 429 before any output. */
function emptyRateLimit(): Response {
	return Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "Rate limited before sending output" } },
		{ status: 429, headers: { "x-should-retry": "false", "retry-after-ms": "1" } },
	);
}

function payloadTooLarge(): Response {
	return Response.json(
		{ type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size" } },
		{ status: 413, headers: { "x-should-retry": "false" } },
	);
}

/** Sends `text` as an agent's custom message, which starts a turn unless `triggerTurn` is false. */
async function sendCard(session: AgentSession, text: string, triggerTurn = true, customType = "card"): Promise<void> {
	await session.sendCustomMessage(
		{ customType, content: text, display: false, attribution: "agent" },
		{ triggerTurn },
	);
	await session.waitForIdle();
}

/** Aborts the running prompt once its reply has streamed the call `toolCallId`. */
async function promptAbortedAtCall(session: AgentSession, prompt: string, toolCallId: string): Promise<void> {
	const streamed = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (
			event.type === "message_update" &&
			event.assistantMessageEvent.type === "toolcall_end" &&
			event.assistantMessageEvent.toolCall.id === toolCallId
		) {
			streamed.resolve();
		}
	});
	const prompted = session.prompt(prompt);
	await streamed.promise;
	await session.abort();
	await prompted;
	unsubscribe();
}

/** Clones what it is given, as extensions that return new message arrays do: symbol-keyed properties are lost. */
const cloningContextHook: ExtensionFactory = pi => {
	pi.on("context", event => ({ messages: structuredClone(event.messages) }));
};

/** A rule that interrupts a reply as soon as it says FORBIDDEN. */
const NO_FORBIDDEN: Rule = {
	name: "no-forbidden",
	path: "rules/no-forbidden.md",
	content: "Do not say FORBIDDEN.",
	condition: ["FORBIDDEN"],
	_source: { provider: "test", providerName: "test", path: "rules/no-forbidden.md", level: "project" },
};
const RULE_BREAKING = "Partial FORBIDDEN answer";
const ruleSettings = (contextMode: "keep" | "discard") => ({
	"ttsr.enabled": true,
	"ttsr.contextMode": contextMode,
	"ttsr.interruptMode": "always",
});
const breaksRule = (turn: number): Response | undefined =>
	turn === 1
		? eventStream(turn, [
				...textBlock(RULE_BREAKING),
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 3 },
				},
				{ type: "message_stop" },
			])
		: undefined;

describe("a failed turn the live requests kept sending", () => {
	it.each([
		["", undefined],
		[" with a context hook that clones its messages", [cloningContextHook]],
	])(
		"goes out where it stood, with the controls after it%s",
		async (_label, extensions) => {
			await run({
				extensions,
				reply: turn => (turn === 2 ? failsAfter(turn) : undefined),
				live: async (session, requests) => {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.prompt("Answer at high effort");
					await session.prompt("Prompt whose answer fails");
					session.setThinkingLevel(ThinkingLevel.Low);
					await session.prompt("Answer at low effort");
					expect(repliesOf(requests[2]!)).toContain(PARTIAL);
				},
				reopened: async (session, requests) => {
					// A rebuilt context never ends on a failed turn or continues from it.
					expect(
						session.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
					).toBe(false);
					await continuesLive()(session, requests);
				},
			});
		},
		TIMEOUT,
	);

	it.each([
		["", undefined],
		[" with a context hook that clones its messages", [cloningContextHook]],
	])(
		"keeps the controls of a request that got an empty 429%s",
		async (_label, extensions) => {
			const controls = (request: MessagesRequest) =>
				request.messages.flatMap((message, index) => (message.role === "system" ? [{ index, message }] : []));
			await run({
				extensions,
				reply: turn => (turn === 2 ? emptyRateLimit() : undefined),
				live: async (session, requests) => {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.prompt("Answer at high effort");
					session.setThinkingLevel(ThinkingLevel.Low);
					await session.prompt("Refused prompt");
					session.setThinkingLevel(ThinkingLevel.High);
					await session.prompt("Answer at high effort again");
					expect(JSON.stringify(controls(requests[2]!))).toContain('"effort":"low"');
				},
				reopened: async (session, requests) => {
					const before = controls(requests[2]!);
					await continuesLive(request => expect(controls(request)).toEqual(before))(session, requests);
				},
			});
		},
		TIMEOUT,
	);

	it(
		"goes back with its tool calls and their results",
		async () => {
			await run({
				reply: turn =>
					turn === 1
						? eventStream(turn, [...textBlock(PARTIAL), ...toolBlock(1, "toolu_failed", PROBE)], true)
						: undefined,
				live: async (session, requests) => {
					await promptAbortedAtCall(session, "Call the probe and abort mid-stream", "toolu_failed");
					await session.prompt("Next prompt after the aborted turn");
					expect(toolResultOf(requests[1], "toolu_failed")).toBeDefined();
				},
				reopened: async (session, requests) => {
					expect(session.messages.some(message => message.role === "toolResult")).toBe(false);
					await continuesLive(request => expect(toolResultOf(request, "toolu_failed")).toBeDefined())(
						session,
						requests,
					);
				},
			});
		},
		TIMEOUT,
	);

	it(
		"still declares a tool only its request declared",
		async () => {
			const { live, reopened } = await liveAndReopened(
				{
					toolNames: [PROBE, "read"],
					reply: turn => (turn === 2 ? failsAfter(turn) : undefined),
					live: async (session, requests) => {
						await session.setActiveToolsByName([PROBE]);
						await session.prompt("Answer with the probe");
						await session.setActiveToolsByName([PROBE, "read"]);
						await session.prompt("Prompt whose answer fails");
						expect(requests[0]!.tools?.map(tool => tool.name)).not.toContain("read");
					},
				},
				async session => {
					await session.setActiveToolsByName([PROBE]);
					await session.prompt("Go on without read");
				},
			);
			expect(live.request.tools?.map(tool => tool.name)).toContain("read");
			expect(reopened.body).toEqual(live.body);
		},
		TIMEOUT,
	);

	it(
		"reaches context hooks and stays masked",
		async () => {
			let placeholder = "";
			const seen: string[] = [];
			await run({
				secrets: true,
				extensions: [
					pi => {
						pi.on("context", event => {
							seen.push(JSON.stringify(event.messages));
							return { messages: event.messages };
						});
					},
				],
				reply: turn => (turn === 1 ? failsAfter(turn, `Partial reply echoing ${placeholder}`) : undefined),
				live: async (session, requests) => {
					placeholder = session.obfuscator?.obfuscate(SECRET) ?? "";
					expect(placeholder).not.toBe("");
					await session.prompt(`Use secret ${SECRET} and fail`);
					await session.prompt("Next prompt after the masked failure");
					expect(repliesOf(requests[1]!)).toContain(placeholder);
					seen.length = 0;
				},
				reopened: continuesLive(request => {
					expect(repliesOf(request)).toContain(placeholder);
					expect(JSON.stringify(request)).not.toContain(SECRET);
					expect(seen.join("\n")).toContain("Partial reply echoing");
				}),
			});
		},
		TIMEOUT,
	);

	const CARD = "Background job finished: build ok.";
	it.each<[string, (session: AgentSession) => Promise<void>]>([
		["a custom message sent to start a turn", session => sendCard(session, CARD)],
		[
			"an agent's custom prompt",
			async session => {
				await session.promptCustomMessage({
					customType: "card",
					content: CARD,
					display: false,
					attribution: "agent",
				});
			},
		],
		[
			"a steered custom message",
			async session => {
				session.agent.steer({
					role: "custom",
					customType: "card",
					content: CARD,
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				});
				await session.agent.continue();
				await session.waitForIdle();
			},
		],
	])(
		"stays before %s, live and after a reopen",
		async (_label, startTurn) => {
			await run({
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async (session, requests) => {
					await session.prompt("Prompt whose answer fails");
					await startTurn(session);
					expect(repliesOf(requests[1]!)).toContain(PARTIAL);
					expect(textOf(requests[1]!.messages)).toContain(CARD);
				},
				reopened: continuesLive(request => expect(repliesOf(request)).toContain(PARTIAL)),
			});
		},
		TIMEOUT,
	);

	it.each(["followUp", "nextTurn"] as const)(
		"stays before a custom message queued as %s while it failed",
		async deliverAs => {
			const streaming = Promise.withResolvers<void>();
			let fail = () => {};
			await run({
				reply: turn => {
					if (turn !== 1) return undefined;
					const reader = failsAfter(turn).body!.getReader();
					const body = new ReadableStream<Uint8Array>({
						async start(controller) {
							const { value } = await reader.read();
							const events = new TextDecoder().decode(value).split("event: error");
							controller.enqueue(new TextEncoder().encode(events[0]));
							fail = () => {
								controller.enqueue(new TextEncoder().encode(`event: error${events[1]}`));
								controller.close();
							};
							streaming.resolve();
						},
					});
					return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
				},
				live: async (session, requests) => {
					const prompted = session.prompt("Prompt whose stream fails");
					await streaming.promise;
					await session.sendCustomMessage(
						{ customType: "card", content: CARD, display: false, attribution: "agent" },
						deliverAs === "followUp" ? { deliverAs } : { deliverAs, triggerTurn: true },
					);
					fail();
					await prompted;
					await session.waitForIdle();
					expect(requests).toHaveLength(2);
					expect(repliesOf(requests[1]!)).toContain(PARTIAL);
				},
				reopened: continuesLive(request => expect(repliesOf(request)).toContain(PARTIAL)),
			});
		},
		TIMEOUT,
	);

	it(
		"goes out in the first request of a reopened session that a custom message starts, and in every later one",
		async () => {
			const { live, reopened } = await liveAndReopened(
				{
					reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
					live: session => session.prompt("Prompt whose answer fails").then(() => {}),
				},
				async (session, requests) => {
					await sendCard(session, CARD);
					expect(repliesOf(requests[1]!)).toContain(PARTIAL);
					await session.prompt("Prompt after the card");
					expectContinues(requests[1], requests[2]);
				},
			);
			expect(reopened.body).toEqual(live.body);
		},
		TIMEOUT,
	);

	it(
		"goes back before an eval snapshot that trails it",
		async () => {
			const SNAPSHOT = "Eval runtime state: python kernel active.";
			await run({
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async (session, requests) => {
					await session.prompt("Prompt whose answer fails");
					await sendCard(session, SNAPSHOT, false, EVAL_STATE_CONTEXT_TYPE);
					await session.prompt("Prompt after the snapshot");
					expect(textOf(requests[1]!.messages)).toContain(SNAPSHOT);
				},
				reopened: continuesLive(request => expect(repliesOf(request)).toContain(PARTIAL)),
			});
		},
		TIMEOUT,
	);

	it(
		"shows in /context with its own time and origin",
		async () => {
			let failedAt = 0;
			await run({
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async session => {
					await session.prompt("Prompt whose answer fails");
					const failed = session.sessionManager
						.getBranch()
						.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
					if (failed?.type !== "message") throw new Error("Expected the stored failed turn");
					failedAt = failed.message.timestamp += 5_000;
					await session.sessionManager.rewriteEntries();
					await session.prompt("Next turn after the failure");
				},
				reopened: async session => {
					const shown = buildSessionContextView(session)
						.categories.find(category => category.id === "assistant-messages")
						?.entries.find(entry => entry.text.includes(PARTIAL));
					expect(shown?.timestamp).toBe(failedAt);
					expect(shown?.info).toBeUndefined();
				},
			});
		},
		TIMEOUT,
	);

	it(
		"stays in the messages after a keep-mode rule interrupt and its injection",
		async () => {
			await run({
				settings: ruleSettings("keep"),
				rules: [NO_FORBIDDEN],
				reply: breaksRule,
				live: async (session, requests) => {
					await session.prompt("Prompt whose answer breaks a rule");
					await session.waitForIdle();
					expect(repliesOf(requests[1]!)).toContain(RULE_BREAKING);
					await session.prompt("Next prompt after the interrupt");
				},
				reopened: continuesLive(request => expect(repliesOf(request)).toContain(RULE_BREAKING)),
			});
		},
		TIMEOUT,
	);
});

describe("a failed turn a later turn continued from", () => {
	const retrying = { "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 1 };

	it.each<[string, (turn: number) => Response, string]>([
		[
			"a cut stream",
			turn => eventStream(turn, textBlock(PARTIAL).slice(0, 2)),
			"The provider connection dropped mid-response",
		],
		[
			"a call that broke its strict tool schema",
			turn =>
				eventStream(turn, [
					...textBlock(PARTIAL),
					{
						type: "message_delta",
						delta: { stop_reason: "schema_enforcement_failed", stop_sequence: null },
						usage: { output_tokens: 3 },
					},
					{ type: "message_stop" },
				]),
			"a tool call did not match that tool's input schema",
		],
	])(
		"stays with the reminder that continued it after %s",
		async (_label, fails, reminder) => {
			await run({
				settings: retrying,
				reply: turn => (turn === 1 ? fails(turn) : undefined),
				live: async (session, requests) => {
					await session.prompt("Prompt whose reply fails after its text");
					await session.waitForIdle();
					expect(requests).toHaveLength(2);
					expect(textOf(requests[1]!.messages)).toContain(reminder);
					await session.prompt("Next prompt after the continuation");
				},
				reopened: continuesLive(request => {
					expect(repliesOf(request)).toContain(PARTIAL);
					expect(textOf(request.messages)).toContain(reminder);
				}),
			});
		},
		TIMEOUT,
	);

	it.each<[string, Step]>([
		["the next prompt", session => session.prompt("Prompt after the cut streams").then(() => {})],
		["a manual Retry", retry],
	])(
		"stays with its reminder for %s when every continuation was cut too",
		async (_label, act) => {
			const { live, reopened } = await liveAndReopened(
				{
					settings: retrying,
					reply: turn => (turn <= 4 ? eventStream(turn, textBlock(`Part ${turn}.`).slice(0, 2)) : undefined),
					live: async (session, requests) => {
						await session.prompt("Prompt whose replies are all cut");
						await session.waitForIdle();
						expect(requests).toHaveLength(4);
					},
				},
				act,
			);
			expect(repliesOf(live.request)).toContain("Part 1.");
			expect(repliesOf(live.request)).toContain("Part 3.");
			expect(reopened.body).toEqual(live.body);
		},
		TIMEOUT,
	);

	it(
		"stays with its results when the attempt after the one it was kept for fails too",
		async () => {
			await run({
				settings: retrying,
				reply: turn =>
					turn === 1 ? failsAtTool(turn, "toolu_kept") : turn === 2 ? failsAfter(turn, "   ") : undefined,
				live: async (session, requests) => {
					await session.prompt("Prompt whose tool turn fails");
					expect(requests).toHaveLength(3);
					for (const request of requests.slice(1)) expect(toolResultOf(request, "toolu_kept")).toBeDefined();
				},
				reopened: continuesLive(request => expect(toolResultOf(request, "toolu_kept")).toBeDefined()),
			});
		},
		TIMEOUT,
	);

	it(
		"stays with its results after an automatic retry kept it, and shows as retried",
		async () => {
			await run({
				settings: retrying,
				reply: turn => (turn === 1 ? failsAtTool(turn, "toolu_kept") : undefined),
				live: async (session, requests) => {
					await session.prompt("Prompt whose tool turn fails");
					await session.waitForIdle();
					expect(toolResultOf(requests[1], "toolu_kept")).toBeDefined();
					const kept = session.sessionManager
						.getBranch()
						.find(entry => entry.type === "message" && entry.message.role === "assistant");
					if (kept?.type !== "message" || kept.message.role !== "assistant")
						throw new Error("Expected the kept turn");
					expect(kept.message.retryRecovery?.status).toBe("recovered");
					expect(resolveAssistantErrorPresentation(kept.message).kind).toBe("compact-recovered");
					await session.prompt("Next prompt after the kept turn");
				},
				reopened: continuesLive(request => expect(toolResultOf(request, "toolu_kept")).toBeDefined()),
			});
		},
		TIMEOUT,
	);
});

describe("a failed turn the live context dropped", () => {
	it(
		"does not come back after a Retry past a note that started no turn",
		async () => {
			const NOTE = "Note appended without starting a turn.";
			await run({
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async (session, requests) => {
					await session.prompt("Prompt whose answer fails");
					await sendCard(session, NOTE, false);
					await retry(session, requests);
					expect(textOf(requests[1]!.messages)).toContain(NOTE);
					expect(repliesOf(requests[1]!)).not.toContain(PARTIAL);
					expect(marks(session)).toEqual([{ entryId: expect.any(String) }]);
				},
				reopened: continuesLive(request => expect(repliesOf(request)).not.toContain(PARTIAL)),
			});
		},
		TIMEOUT,
	);

	it(
		"comes back on a branch that leaves the tree before the Retry",
		async () => {
			await run({
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async (session, requests) => {
					await session.prompt("Prompt whose answer fails");
					await sendCard(session, "Note appended before the Retry.", false);
					const beforeRetry = session.sessionManager.getLeafId();
					if (!beforeRetry) throw new Error("Expected a leaf before the Retry");
					await retry(session, requests);
					expect((await session.navigateTree(beforeRetry, { summarize: false })).cancelled).toBe(false);
					expect(marks(session)).toEqual([]);
					await session.prompt("Continue on the branch before the Retry");
					expect(repliesOf(requests[2]!)).toContain(PARTIAL);
				},
			});
		},
		TIMEOUT,
	);

	it(
		"does not come back after a discard-mode rule interrupt",
		async () => {
			await run({
				settings: ruleSettings("discard"),
				rules: [NO_FORBIDDEN],
				reply: breaksRule,
				live: async (session, requests) => {
					await session.prompt("Prompt whose answer breaks a rule");
					await session.waitForIdle();
					expect(repliesOf(requests[1]!)).not.toContain(RULE_BREAKING);
					await session.prompt("Next prompt after the interrupt");
				},
				reopened: continuesLive(request => {
					expect(repliesOf(request)).not.toContain(RULE_BREAKING);
					expect(textOf(request.messages)).toContain("violated user-defined rule");
				}),
			});
		},
		TIMEOUT,
	);

	it(
		"leaves the rule's reminder in place when an abort follows it at once",
		async () => {
			await run({
				settings: ruleSettings("discard"),
				rules: [NO_FORBIDDEN],
				reply: breaksRule,
				live: async (session, requests) => {
					const append = session.agent.appendMessage.bind(session.agent);
					let aborted: Promise<void> | undefined;
					const appends = vi.spyOn(session.agent, "appendMessage").mockImplementation(message => {
						append(message);
						if (message.role !== "custom" || message.customType !== "ttsr-injection") return;
						queueMicrotask(() => {
							aborted = session.abort();
						});
					});
					await session.prompt("Prompt whose answer breaks a rule");
					await aborted;
					appends.mockRestore();
					expect(requests).toHaveLength(1);
					await session.prompt("Next prompt after the abort");
				},
				reopened: continuesLive(request => {
					expect(repliesOf(request)).not.toContain(RULE_BREAKING);
					expect(textOf(request.messages)).toContain("violated user-defined rule");
				}),
			});
		},
		TIMEOUT,
	);

	it(
		"does not come back when a row admitted after it stays before the rule's injection",
		async () => {
			const ADMITTED = "Notice admitted after the interrupted turn.";
			await run({
				settings: ruleSettings("discard"),
				rules: [NO_FORBIDDEN],
				reply: breaksRule,
				live: async (session, requests) => {
					let admitted = false;
					const unsubscribe = session.subscribe(event => {
						if (admitted || event.type !== "message_end" || event.message.role !== "assistant") return;
						admitted = true;
						session.agent.emitExternalEvent({
							type: "message_end",
							message: {
								role: "developer",
								content: [{ type: "text", text: ADMITTED }],
								attribution: "agent",
								timestamp: Date.now(),
							},
						});
					});
					await session.prompt("Prompt whose answer breaks a rule");
					await session.waitForIdle();
					unsubscribe();
					expect(repliesOf(requests[1]!)).not.toContain(RULE_BREAKING);
					expect(textOf(requests[1]!.messages)).toContain(ADMITTED);
					await session.prompt("Next prompt after the interrupt");
				},
				reopened: continuesLive(request => expect(repliesOf(request)).not.toContain(RULE_BREAKING)),
			});
		},
		TIMEOUT,
	);

	const goal = {
		id: "goal-dropped-turn",
		objective: "finish the ongoing work",
		status: "active",
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: 0,
		updatedAt: 0,
	} as const;
	const cancelsRetry = (session: AgentSession, event: AgentSessionEvent) => {
		if (event.type !== "auto_retry_start") return;
		// The failed turn leaves the live context right before the wait starts.
		const cancelOnceWaiting = () => {
			if (session.agent.state.messages.at(-1)?.role === "assistant") setImmediate(cancelOnceWaiting);
			else session.abortRetry();
		};
		cancelOnceWaiting();
	};
	const waitsForRetry = { "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 5_000 };
	/** A prompt at high effort, then one at low effort that `failure` ends and the live context drops. */
	const dropsSecondTurn = (
		failure: () => Response,
		options: { settings?: Record<string, unknown>; goal?: boolean } = {},
	): Omit<Scenario, "reopened"> => ({
		settings: options.settings,
		reply: turn => (turn === 2 ? failure() : undefined),
		live: async (session, requests) => {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Answer at high effort");
			session.setThinkingLevel(ThinkingLevel.Low);
			if (options.goal) session.setGoalModeState({ enabled: true, mode: "active", goal });
			const unsubscribe = session.subscribe(event => cancelsRetry(session, event));
			await session.prompt("Prompt that fails at low effort");
			await session.waitForIdle();
			unsubscribe();
			if (options.goal) session.setGoalModeState(undefined);
			expect(requests).toHaveLength(2);
			expect(marks(session)).toEqual([{ entryId: expect.any(String), dropped: true }]);
		},
	});

	it.each([
		[
			"a failure without visible text whose retry wait was cancelled",
			dropsSecondTurn(() => failsAfter(2, "   "), { settings: waitsForRetry }),
		],
		["an HTTP 413 no compaction can answer", dropsSecondTurn(payloadTooLarge)],
		["that HTTP 413 with a goal active", dropsSecondTurn(payloadTooLarge, { goal: true })],
		[
			"a context overflow after some text",
			dropsSecondTurn(() =>
				failsAfter(2, PARTIAL, {
					type: "invalid_request_error",
					message: "prompt is too long: 1000001 tokens > 1000000 maximum",
				}),
			),
		],
	])(
		"does not come back after %s",
		async (_label, scenario) => {
			const { live, reopened } = await liveAndReopened(scenario, async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Prompt after the dropped turn");
			});
			expect(reopened.body).toEqual(live.body);
			expect(repliesOf(live.request)).not.toContain(PARTIAL);
			expect(JSON.stringify(live.request.messages)).not.toContain('"effort":"low"');
		},
		TIMEOUT,
	);

	it.each([
		[
			"a failure without visible text whose retry wait was cancelled",
			dropsSecondTurn(() => failsAfter(2, "   "), { settings: waitsForRetry }),
		],
		["an HTTP 413 no compaction can answer", dropsSecondTurn(payloadTooLarge)],
	])(
		"is still found by a manual Retry after %s",
		async (_label, scenario) => {
			const { live, reopened } = await liveAndReopened(scenario, async (session, requests) => {
				session.setThinkingLevel(ThinkingLevel.High);
				await retry(session, requests);
				expect(requests).toHaveLength(3);
			});
			expect(live.request.messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);
			expect(reopened.body).toEqual(live.body);
		},
		TIMEOUT,
	);
});

describe("a retry whose mark cannot be stored", () => {
	it.each<[string, (turn: number) => Response, (session: AgentSession) => { mockRestore(): void }]>([
		[
			"of the turn it keeps",
			turn => failsAtTool(turn, "toolu_kept"),
			session => vi.spyOn(session.sessionManager, "rewriteEntries").mockRejectedValueOnce(new Error("disk full")),
		],
		["of the turn it drops", turn => failsAfter(turn, "   "), refuseMark],
	])(
		"still asks the model again: the mark %s",
		async (_label, fails, refuse) => {
			await run({
				settings: { "retry.enabled": true, "retry.baseDelayMs": 1 },
				reply: turn => (turn === 1 ? fails(turn) : undefined),
				live: async (session, requests) => {
					const ends: boolean[] = [];
					session.subscribe(event => {
						if (event.type === "auto_retry_end") ends.push(event.success);
					});
					const refused = refuse(session);
					await session.prompt("Prompt whose first reply fails");
					await session.waitForIdle();
					refused.mockRestore();
					expect(requests).toHaveLength(2);
					expect(ends).toEqual([true]);
				},
			});
		},
		TIMEOUT,
	);

	it(
		"still asks the model again on a manual Retry",
		async () => {
			await run({
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async (session, requests) => {
					await session.prompt("Prompt whose reply fails");
					const refused = refuseMark(session);
					await retry(session, requests);
					refused.mockRestore();
					expect(requests).toHaveLength(2);
					expect(repliesOf(requests[1]!)).not.toContain(PARTIAL);
				},
			});
		},
		TIMEOUT,
	);

	/** Refuses the next `retry-replaced-turn` entry, as a full disk would. */
	function refuseMark(session: AgentSession): { mockRestore(): void } {
		const append = session.sessionManager.appendCustomEntry.bind(session.sessionManager);
		return vi.spyOn(session.sessionManager, "appendCustomEntry").mockImplementation((customType, data) => {
			if (customType === "retry-replaced-turn") throw new Error("disk full");
			return append(customType, data);
		});
	}
});

describe("a failed turn in a session whose context is rebuilt while it runs", () => {
	/** Rebuilds the live context from the session as an automatic retry is announced, as a model switch would. */
	const rebuildAtRetry = (session: AgentSession) =>
		session.subscribe(event => {
			if (event.type !== "auto_retry_start") return;
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		});
	it(
		"still leaves the context when its automatic retry starts",
		async () => {
			const { live, reopened } = await liveAndReopened(
				{
					settings: { "retry.enabled": true, "retry.baseDelayMs": 5_000 },
					reply: turn => (turn === 1 ? failsAfter(turn, "   ") : undefined),
					live: async session => {
						session.setThinkingLevel(ThinkingLevel.Low);
						rebuildAtRetry(session);
						session.subscribe(event => {
							if (event.type === "auto_retry_start") setTimeout(() => session.abortRetry(), 50);
						});
						await session.prompt("Prompt that fails at low effort");
						expect(marks(session)).toEqual([{ entryId: expect.any(String), dropped: true }]);
					},
				},
				async session => {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.prompt("Prompt after the cancelled retry");
				},
			);
			expect(JSON.stringify(live.request.messages)).not.toContain('"effort":"low"');
			expect(reopened.body).toEqual(live.body);
		},
		TIMEOUT,
	);

	it(
		"goes out with its results when its automatic retry keeps it",
		async () => {
			await run({
				settings: { "retry.enabled": true, "retry.baseDelayMs": 1 },
				reply: turn => (turn === 1 ? failsAtTool(turn, "toolu_failed") : undefined),
				live: async (session, requests) => {
					rebuildAtRetry(session);
					await session.prompt("Prompt whose tool turn fails");
					expect(requests).toHaveLength(2);
					expect(toolResultOf(requests[1]!, "toolu_failed")).toBeDefined();
				},
				reopened: continuesLive(),
			});
		},
		TIMEOUT,
	);

	it.each(["discard", "keep"] as const)(
		"is still found by the rule that interrupted it in %s mode",
		async mode => {
			await run({
				settings: ruleSettings(mode),
				rules: [NO_FORBIDDEN],
				reply: breaksRule,
				live: async (session, requests) => {
					const unsubscribe = session.subscribe(event => {
						if (event.type !== "agent_pause") return;
						unsubscribe();
						session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
					});
					await session.prompt("Prompt whose answer breaks a rule");
					await session.waitForIdle();
					expect(requests).toHaveLength(2);
					expect(textOf(requests[1]!.messages)).toContain("violated user-defined rule");
					expect(repliesOf(requests[1]!).includes(RULE_BREAKING)).toBe(mode === "keep");
				},
				reopened: continuesLive(request =>
					expect(repliesOf(request).includes(RULE_BREAKING)).toBe(mode === "keep"),
				),
			});
		},
		TIMEOUT,
	);
});

describe("Retry decides the same live and after a reopen", () => {
	const TWO = ["First partial reply before the card", "Second partial reply to retry"] as const;

	it.each<[string, Omit<Scenario, "reopened">, (request: MessagesRequest) => void]>([
		[
			"past a row kept out of model context",
			{
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async session => {
					await session.prompt("Prompt whose answer fails");
					session.recordBashResult(
						"pwd",
						{
							output: "/tmp",
							exitCode: 0,
							cancelled: false,
							truncated: false,
							totalLines: 1,
							totalBytes: 4,
							outputLines: 1,
							outputBytes: 4,
						},
						{ excludeFromContext: true },
					);
				},
			},
			request => expect(repliesOf(request)).not.toContain(PARTIAL),
		],
		[
			"removing only the second of two failures",
			{
				reply: turn => (turn <= 2 ? failsAfter(turn, TWO[turn - 1]) : undefined),
				live: async session => {
					await session.prompt("First prompt whose answer fails");
					await sendCard(session, "Card that starts a second turn.");
				},
			},
			request => {
				expect(repliesOf(request)).toContain(TWO[0]);
				expect(repliesOf(request)).not.toContain(TWO[1]);
			},
		],
		[
			"keeping a failed tool turn when the request after it was too large",
			{
				reply: turn =>
					turn === 1 ? failsAtTool(turn, "toolu_failed") : turn === 2 ? payloadTooLarge() : undefined,
				live: async (session, requests) => {
					await session.prompt("Prompt whose tool turn fails");
					await sendCard(session, "Card whose request is too large.");
					expect(requests).toHaveLength(2);
				},
			},
			request => expect(toolResultOf(request, "toolu_failed")).toBeDefined(),
		],
		...(["keep", "discard"] as const).map(
			(mode): [string, Omit<Scenario, "reopened">, (request: MessagesRequest) => void] => [
				`after a ${mode}-mode rule interrupt whose continuation never went out`,
				{
					settings: ruleSettings(mode),
					rules: [NO_FORBIDDEN],
					reply: breaksRule,
					live: async (session, requests) => {
						stopSecondModelCall(session);
						await session.prompt("Prompt whose answer breaks a rule");
						await session.waitForIdle();
						expect(requests).toHaveLength(1);
					},
				},
				request => {
					expect(repliesOf(request)).not.toContain(RULE_BREAKING);
					expect(textOf(request.messages)).toContain("violated user-defined rule");
				},
			],
		),
		[
			"after a cut stream whose continuation never went out",
			{
				settings: { "retry.enabled": true },
				reply: turn => (turn === 1 ? eventStream(turn, textBlock(PARTIAL).slice(0, 2)) : undefined),
				live: async (session, requests) => {
					stopSecondModelCall(session);
					await session.prompt("Prompt whose reply is cut off");
					await session.waitForIdle();
					expect(requests).toHaveLength(1);
				},
			},
			request => {
				expect(repliesOf(request)).toContain(PARTIAL);
				expect(textOf(request.messages)).toContain("The provider connection dropped mid-response");
			},
		],
		[
			"after a custom message whose run was stopped before its request",
			{
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async (session, requests) => {
					stopSecondModelCall(session);
					await session.prompt("Prompt whose answer fails");
					await sendCard(session, "Background job finished.");
					expect(requests).toHaveLength(1);
				},
			},
			request => {
				expect(repliesOf(request)).not.toContain(PARTIAL);
				expect(textOf(request.messages)).toContain("Background job finished.");
			},
		],
	])(
		"%s",
		async (_label, scenario, check) => {
			const { live, reopened } = await liveAndReopened(scenario, retry);
			expect(reopened.body).toEqual(live.body);
			check(live.request);
		},
		TIMEOUT,
	);

	it(
		"asks the model again after a failed tool batch and a failed turn with calls of its own",
		async () => {
			let toolRuns = 0;
			const markCounts: number[] = [];
			const { live, reopened } = await liveAndReopened(
				{
					toolNames: ["read"],
					reply: turn => {
						if (turn === 1) {
							return streamedAnswer(
								turn,
								{ type: "tool_use", id: "toolu_read", name: "read", input: {} },
								[{ type: "input_json_delta", partial_json: JSON.stringify({ path: "missing-file.txt" }) }],
								"tool_use",
							);
						}
						return turn === 2
							? eventStream(turn, [...textBlock(PARTIAL), ...toolBlock(1, "toolu_failed", "read")], true)
							: undefined;
					},
					live: session => promptAbortedAtCall(session, "Read the missing file", "toolu_failed"),
				},
				async (session, requests) => {
					const unsubscribe = session.subscribe(event => {
						if (event.type === "tool_execution_start") toolRuns++;
					});
					await retry(session, requests);
					unsubscribe();
					markCounts.push(marks(session).length);
				},
			);
			expect(toolRuns).toBe(0);
			expect(markCounts).toEqual([1, 1]);
			expect(reopened.body).toEqual(live.body);
		},
		TIMEOUT,
	);

	it(
		"marks a failed turn whose stored text is masked",
		async () => {
			let placeholder = "";
			await run({
				secrets: true,
				reply: turn => (turn === 1 ? failsAfter(turn, `Partial reply echoing ${placeholder}`) : undefined),
				live: async session => {
					placeholder = session.obfuscator?.obfuscate(SECRET) ?? "";
					await session.prompt(`Use secret ${SECRET} and fail`);
				},
				reopened: async (session, requests) => {
					await retry(session, requests);
					expect(marks(session)).toHaveLength(1);
					expect(textOf(requests[1]!.messages)).not.toContain("Partial reply echoing");
				},
			});
		},
		TIMEOUT,
	);

	it(
		"does not select a turn an earlier Retry replaced, when that Retry's own failure was not stored",
		async () => {
			await run({
				reply: turn => {
					if (turn === 1) return failsAfter(turn);
					if (turn !== 2) return undefined;
					return Response.json(
						{
							type: "error",
							error: {
								type: "invalid_request_error",
								message: "prompt is too long: 1000001 tokens > 1000000 maximum",
							},
						},
						{ status: 400 },
					);
				},
				live: async (session, requests) => {
					await session.prompt("Prompt whose answer fails");
					await retry(session, requests);
					expect(marks(session)).toHaveLength(1);
				},
				reopened: async (session, requests) => {
					expect(await session.retry()).toBe(false);
					expect(requests).toHaveLength(2);
					expect(marks(session)).toHaveLength(1);
				},
			});
		},
		TIMEOUT,
	);
});

/** Stops the session's second model call before it is sent, as a cost cap does. */
function stopSecondModelCall(session: AgentSession): void {
	let calls = 0;
	session.agent.addBeforeModelCall(() =>
		++calls === 2 ? { stop: true, reason: "stopped before its request" } : undefined,
	);
}

describe("a bare resume decides the same live and after a reopen", () => {
	it.each<[string, Omit<Scenario, "reopened">, (messages: MessagesRequest["messages"]) => void]>([
		[
			"dropping an empty 429 at the end",
			{
				reply: turn => (turn === 2 ? emptyRateLimit() : undefined),
				live: async session => {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.prompt("Answer at high effort");
					session.setThinkingLevel(ThinkingLevel.Low);
					await session.prompt("Prompt refused at low effort");
					session.setThinkingLevel(ThinkingLevel.High);
				},
			},
			messages => expect(JSON.stringify(messages)).not.toContain('"effort":"low"'),
		],
		[
			"with an empty 429 before a card that started a turn and one after it",
			{
				reply: turn => (turn === 2 || turn === 3 ? emptyRateLimit() : undefined),
				live: async session => {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.prompt("Answer at high effort");
					session.setThinkingLevel(ThinkingLevel.Low);
					await session.prompt("Prompt refused at low effort");
					session.setThinkingLevel(ThinkingLevel.Medium);
					await sendCard(session, "Card starting a turn at medium effort.");
					await sendCard(session, "Trailing note without a turn.", false);
				},
			},
			messages => {
				// An empty reply holds no place for an effort: the unanswered prompt goes out at the resumed one.
				expect(JSON.stringify(messages).match(/"effort":"\w+"/g)).toEqual(['"effort":"high"']);
			},
		],
		[
			"keeping a partial failure at the end and sending the directive",
			{
				reply: turn => (turn === 1 ? failsAfter(turn) : undefined),
				live: async session => {
					await session.prompt("Prompt whose answer fails partially");
				},
			},
			messages => {
				expect(textOf(messages)).toContain(PARTIAL);
				expect(messages.length).toBeGreaterThan(2);
			},
		],
		[
			"keeping an empty 429 behind a partial failure and a card",
			{
				reply: turn => (turn === 1 ? failsAfter(turn) : turn === 2 ? emptyRateLimit() : undefined),
				live: async session => {
					session.setThinkingLevel(ThinkingLevel.High);
					await session.prompt("Prompt with a partial failure");
					session.setThinkingLevel(ThinkingLevel.Low);
					await sendCard(session, "Card starting a turn at low effort.");
				},
			},
			messages => {
				expect(textOf(messages)).toContain(PARTIAL);
				expect(JSON.stringify(messages)).toContain('"effort":"low"');
			},
		],
		[
			"counting a partial failure before a length cut-off",
			{
				reply: turn => {
					if (turn === 1) return failsAfter(turn);
					if (turn !== 2) return undefined;
					return streamedAnswer(
						turn,
						{ type: "thinking", thinking: "" },
						[
							{ type: "thinking_delta", thinking: "Planning a long answer" },
							{ type: "signature_delta", signature: "sig" },
						],
						"max_tokens",
					);
				},
				live: async session => {
					await session.prompt("Prompt with a partial failure");
					await sendCard(session, "Card starting a turn that runs out of output.");
				},
			},
			messages => expect(textOf(messages)).toContain(PARTIAL),
		],
	])(
		"%s",
		async (_label, scenario, check) => {
			const { live, reopened } = await liveAndReopened(scenario, async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.resume();
				await session.waitForIdle();
			});
			expect(reopened.body).toEqual(live.body);
			check(live.request.messages);
		},
		TIMEOUT,
	);
});

describe("a side request after a failed turn at the end sends what the live session sends", () => {
	it.each<[string, (session: AgentSession) => Promise<unknown>]>([
		["native compaction", session => session.compact(undefined, { suppressContinuation: true })],
		["handoff", session => session.compact(undefined, { mode: "handoff", suppressContinuation: true })],
		[
			"/btw",
			session =>
				runBtwTurn(session, {
					question: "What was the last answer?",
					conversationKey: "btw:open-tail",
					onTextDelta: () => {},
					signal: new AbortController().signal,
				}),
		],
	])(
		"in %s",
		async (side, ask) => {
			const { live, reopened } = await liveAndReopened(
				{
					nativeCompaction: side === "native compaction",
					settings: { "compaction.methodOrder": ["remote"], "compaction.keepRecentTokens": 1 },
					reply: turn => {
						if (turn === 1) return failsAfter(turn);
						if (turn !== 2 || side === "/btw") return undefined;
						return side === "handoff"
							? streamedAnswer(
									turn,
									{ type: "text", text: "" },
									[{ type: "text_delta", text: "## Goal\nAnswer using the conversation." }],
									"end_turn",
								)
							: streamedAnswer(
									turn,
									{ type: "compaction", content: "Summary", signature: "sig" },
									[],
									"compaction",
								);
					},
					live: async session => {
						await session.prompt("Prompt whose answer fails");
					},
				},
				async (session, requests) => {
					await ask(session);
					expect(requests).toHaveLength(2);
				},
			);
			expect((reopened.body as MessagesRequest).messages).toEqual((live.body as MessagesRequest).messages);
		},
		TIMEOUT,
	);
});
