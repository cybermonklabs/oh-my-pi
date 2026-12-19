/**
 * Once a run's refusal is accepted, no automatic continuation (one that no new input and no explicit call of the host
 * starts) sends a model request for that run. Input from outside the run and an explicit continue start a fresh run.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { GEMINI_HEADER_RUNAWAY_THRESHOLD } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const REFUSAL = new Error("held for review");
const RULE_TEXT = "Do not use .unwrap()";
const unwrapRule: Rule = {
	name: "no-unwrap",
	path: "/tmp/no-unwrap.md",
	content: RULE_TEXT,
	condition: ["\\.unwrap\\("],
	_source: { provider: "test", providerName: "test", path: "/tmp/no-unwrap.md", level: "project" },
};

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let session: AgentSession | undefined;

beforeAll(async () => {
	tempDir = TempDir.createSync("@pi-refused-continuations-");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	authStorage.keys.setRuntime("openrouter", "test-key");
	modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
});

afterAll(() => {
	authStorage.close();
	tempDir.removeSync();
});

afterEach(async () => {
	agentPauseGate.resume();
	await session?.dispose();
	session = undefined;
	vi.restoreAllMocks();
});

/** TTSR waits out fixed settle delays before it continues; one macrotask stands in for each. */
const originalSchedulerWait = scheduler.wait.bind(scheduler);
function collapseSettleDelays(): void {
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	} satisfies AssistantMessage;
}

function reply(text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "start", partial: assistant([]) });
		stream.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text }]) });
	});
	return stream;
}

/** Streams text the rule matches, then ends as the request's abort arrives. */
function unwrapReply(signal: AbortSignal | undefined): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const text = "let val = result.unwrap(";
	queueMicrotask(() => {
		signal?.addEventListener(
			"abort",
			() => stream.push({ type: "error", reason: "aborted", error: assistant([{ type: "text", text }], "aborted") }),
			{ once: true },
		);
		stream.push({ type: "start", partial: assistant([]) });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: assistant([{ type: "text", text }]) });
	});
	return stream;
}

const noteTool: AgentTool = {
	name: "note",
	label: "Note",
	description: "Take a note",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "noted" }] }),
};

/** Streams text the rule matches and one call of {@link noteTool}, so the run goes on to a second request. */
function unwrapThenNote(): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const text = "let val = result.unwrap()";
	const call: ToolCall = { type: "toolCall", id: "call_note", name: "note", arguments: {} };
	queueMicrotask(() => {
		stream.push({ type: "start", partial: assistant([]) });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: assistant([{ type: "text", text }]) });
		stream.push({ type: "done", reason: "toolUse", message: assistant([{ type: "text", text }, call], "toolUse") });
	});
	return stream;
}

/** Streams more planning headers than the Gemini loop guard allows, until the request's abort ends it. */
function headerRunaway(target: Model<Api>, signal: AbortSignal | undefined): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const partial: AssistantMessage = {
		...assistant([{ type: "thinking", thinking: "" }]),
		api: target.api,
		provider: target.provider,
		model: target.id,
	};
	let aborted = false;
	signal?.addEventListener(
		"abort",
		() => {
			aborted = true;
			stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } });
		},
		{ once: true },
	);
	void (async () => {
		stream.push({ type: "start", partial });
		stream.push({ type: "thinking_start", contentIndex: 0, partial });
		for (let i = 0; i < GEMINI_HEADER_RUNAWAY_THRESHOLD + 2 && !aborted; i++) {
			const delta = `**Refining Stage ${i}**\n\nReworking module_${i} so handler_${i} routes Stage${i}Result.\n\n`;
			stream.push({ type: "thinking_delta", contentIndex: 0, delta, partial });
			// One macrotask per delta: the guard's abort, made as the session handles a delta, lands between them.
			await scheduler.yield();
		}
	})();
	return stream;
}

/** Streams an `edit` call whose final preview fails, and stays open: only the streaming-edit guard's abort ends it. */
function failingEditPreview(target: Model<Api>, args: Record<string, unknown>): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const toolCall: ToolCall = { type: "toolCall", id: "edit-call-1", name: "edit", arguments: args };
	const partial: AssistantMessage = {
		...assistant([toolCall], "toolUse"),
		api: target.api,
		provider: target.provider,
		model: target.id,
	};
	stream.push({ type: "start", partial });
	stream.push({ type: "toolcall_start", contentIndex: 0, partial });
	const encoded = JSON.stringify(args);
	for (let offset = 0; offset < encoded.length; offset += 7) {
		stream.push({ type: "toolcall_delta", contentIndex: 0, delta: encoded.slice(offset, offset + 7), partial });
	}
	stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
	return stream;
}

function ttsr(interruptMode: "always" | "never"): TtsrManager {
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode,
		repeatMode: "once",
		repeatGap: 10,
	});
	manager.addRule(unwrapRule);
	return manager;
}

/**
 * A session whose agent sends each request to `respond`, which reads the session it belongs to. `requests` holds each
 * request's messages as JSON.
 */
function createSession(options: {
	respond: (
		current: AgentSession,
		count: number,
		target: Model<Api>,
		context: Context,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
	ttsrManager?: TtsrManager;
	tools?: AgentTool[];
	extensionRunner?: ExtensionRunner;
	sessionManager?: SessionManager;
	model?: Model<Api>;
	settings?: Record<string, unknown>;
	/** Register `tools` with the session too, as a session that streams a tool's previews needs. */
	registerTools?: true;
}) {
	const requests: string[] = [];
	const sessionModel = options.model ?? model;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: sessionModel, systemPrompt: ["Test"], tools: options.tools ?? [] },
		convertToLlm,
		streamFn: (target, context, streamOptions) => {
			requests.push(JSON.stringify(context.messages));
			return options.respond(created, requests.length, target, context, streamOptions);
		},
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		...options.settings,
	});
	if (options.model) settings.setModelRole("default", `${sessionModel.provider}/${sessionModel.id}`);
	const created = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		settings,
		modelRegistry,
		ttsrManager: options.ttsrManager,
		extensionRunner: options.extensionRunner,
		toolRegistry: options.registerTools ? new Map(options.tools?.map(tool => [tool.name, tool])) : undefined,
	});
	session = created;
	return { session: created, requests };
}

/** Accepts the refusal on the run live now, as a dispatch hold's refusal reaches it, and fails the request. */
async function refuse(current: AgentSession): Promise<never> {
	current.primaryRunRefusalRecorder()(REFUSAL);
	throw REFUSAL;
}

describe("automatic continuations after a run's accepted refusal", () => {
	// The stream window: a refusal accepted on the response TTSR is checking, before TTSR's check of the same delta (a
	// subscriber hears the delta first). Failure mode: TTSR's interrupt task schedules its continuation and the refused
	// run gets a hidden second request.
	it("starts no TTSR interrupt continuation when the run accepted its refusal before TTSR aborted it", async () => {
		collapseSettleDelays();
		let recordRefusal: ((value: unknown) => void) | undefined;
		const { session, requests } = createSession({
			ttsrManager: ttsr("always"),
			respond: (current, count, _model, _context, options) => {
				if (count > 1) return reply("Fixed");
				recordRefusal = current.primaryRunRefusalRecorder();
				return unwrapReply(options?.signal);
			},
		});
		session.subscribe(event => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
				recordRefusal?.(REFUSAL);
		});

		await session.prompt("Write some Rust code").catch(() => {});
		await session.waitForIdle();

		expect({ requests: requests.length, abortPending: session.isTtsrAbortPending }).toEqual({
			requests: 1,
			abortPending: false,
		});
	});

	// Control: an interrupt of a run that accepted no refusal still continues, with the rule's reminder in the request.
	it("continues an unrefused TTSR interrupt with the rule's reminder", async () => {
		collapseSettleDelays();
		const { session, requests } = createSession({
			ttsrManager: ttsr("always"),
			respond: (_current, count, _model, _context, options) =>
				count > 1 ? reply("Fixed") : unwrapReply(options?.signal),
		});

		await session.prompt("Write some Rust code");
		await session.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(requests[1]).toContain(RULE_TEXT);
	});

	// The before-tool window: an extension's handler of the first of two tool calls accepts the run's refusal; TTSR's AST
	// rule matches the second call. Failure mode: the second call's pre-dispatch hooks still run, TTSR aborts on it and
	// schedules its interrupt continuation, and the refused run gets a hidden second request.
	it("runs no later call's pre-dispatch hook, and starts no TTSR turn, once a hook accepted the run's refusal", async () => {
		collapseSettleDelays();
		const parameters = type({ path: "string", content: "string" });
		const writeTool: AgentTool<typeof parameters> = {
			name: "write",
			label: "Write",
			description: "Write a file",
			parameters,
			matcherDigest: args => {
				if (!args || typeof args !== "object" || !("content" in args)) return undefined;
				return typeof args.content === "string" ? args.content : undefined;
			},
			execute: async () => ({ content: [{ type: "text", text: "Written" }] }),
		};
		const ttsrManager = ttsr("always");
		ttsrManager.addRule({
			name: "no-console",
			path: "no-console.md",
			content: "Do not add console.log calls.",
			astCondition: ["console.log($$$)"],
			scope: ["tool:write(*.ts)"],
			_source: { provider: "test", providerName: "test", path: "no-console.md", level: "project" },
		});
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							name: "write",
							arguments: { path: path.join(tempDir.path(), "a.ts"), content: "const a = 1;" },
						},
						{
							type: "toolCall",
							name: "write",
							arguments: { path: path.join(tempDir.path(), "b.ts"), content: "console.log('blocked');" },
						},
					],
				},
			],
			handler: () => ({ content: ["Done"] }),
		});
		const sessionManager = SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		let refusingSession: AgentSession | undefined = undefined;
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("tool_call", () => {
					refusingSession?.primaryRunRefusalRecorder()(REFUSAL);
					return undefined;
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"refuse-at-first-call",
		);
		const { session } = createSession({
			ttsrManager,
			tools: [writeTool as AgentTool],
			sessionManager,
			extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry),
			respond: (_current, _count, target, context, options) => mock.stream(target, context, options),
		});
		refusingSession = session;
		const triggered: string[] = [];
		session.subscribe(event => {
			if (event.type === "ttsr_triggered") triggered.push(...event.rules.map(rule => rule.name));
		});

		await session.prompt("Write both files").catch(() => {});
		await session.waitForIdle();

		expect({ requests: mock.calls.length, triggered }).toEqual({ requests: 1, triggered: [] });
	});

	// TTSR's deferred notice is input the agent queued itself. Failure mode: after the run is refused at its next request,
	// the queued drain or TTSR's own continuation delivers the notice in a hidden third request.
	it("delivers no TTSR notice queued before the refusal, and starts no turn for it", async () => {
		collapseSettleDelays();
		const { session, requests } = createSession({
			ttsrManager: ttsr("never"),
			tools: [noteTool],
			respond: (current, count) => {
				if (count === 2) return refuse(current);
				return count > 2 ? reply("Noted") : unwrapThenNote();
			},
		});

		await session.prompt("Write some Rust code").catch(() => {});
		await session.waitForIdle();

		expect({ requests: requests.length, delivered: requests.some(request => request.includes(RULE_TEXT)) }).toEqual({
			requests: 2,
			delivered: false,
		});
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	});

	// A run started inside TTSR's settle delay is refused as `/pause` releases its held request; TTSR's task then
	// schedules its continuation as that run's. Failure mode: the continuation starts a request after the refusal.
	it("starts no TTSR continuation after a run started inside TTSR's delay is refused at the /pause hold", async () => {
		const delay = Promise.withResolvers<void>();
		vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
			if (delayMs === 50) await delay.promise;
			return originalSchedulerWait(0, options);
		});
		const held = Promise.withResolvers<void>();
		const ends = Promise.withResolvers<void>();
		let runEnds = 0;
		const { session, requests } = createSession({
			ttsrManager: ttsr("always"),
			respond: async (current, count, _model, _context, options) => {
				if (count === 1) {
					await current.followUp("Also check the tests");
					return unwrapReply(options?.signal);
				}
				if (count === 2) {
					agentPauseGate.pause();
					held.resolve();
					await options?.beforeDispatch?.();
					return refuse(current);
				}
				return reply("Fixed");
			},
		});
		session.subscribe(event => {
			if (event.type === "agent_end" && ++runEnds === 2) ends.resolve();
		});

		// A hidden turn the session starts on its own: its run does not wait for TTSR's continuation to end.
		session.queueDeferredMessage({
			role: "custom",
			customType: "test-turn",
			content: "Write some Rust code",
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});
		await held.promise;
		agentPauseGate.resume();
		await ends.promise;
		delay.resolve();
		await session.waitForIdle();

		// The second request is the drain's run of the follow-up, the one the hold refused; no request sends TTSR's reminder.
		expect({
			requests: requests.length,
			drained: requests[1]?.includes("Also check the tests"),
			reminded: requests.some(request => request.includes(RULE_TEXT)),
		}).toEqual({ requests: 2, drained: true, reminded: false });
	});

	// Control: the user's follow-up queued before the refusal, which the refused request never carried, is the user's
	// input, not an automatic continuation: the queued drain still delivers it in a fresh run.
	it("delivers a user follow-up queued before the refusal and untouched by it in a fresh run", async () => {
		const { session, requests } = createSession({
			respond: async (current, count) => {
				if (count > 1) return reply("Checked");
				await current.followUp("Also check the tests");
				return refuse(current);
			},
		});

		await session.prompt("Answer").catch(() => {});
		await session.waitForIdle();

		expect({
			requests: requests.length,
			firstCarried: requests[0]?.includes("Also check the tests"),
			delivered: requests[1]?.includes("Also check the tests"),
			queued: session.getQueuedMessages().followUp,
		}).toEqual({ requests: 2, firstCarried: false, delivered: true, queued: [] });
	});

	// Control: an explicit continue of the host after the refusal starts a fresh run. The resume is the bare resume of
	// the refused prompt (it adds no prompt of its own), and the re-answer goes on from the answer the host recorded.
	it.each(["retry", "resume", "ask re-answer"] as const)(
		"starts a fresh run for an explicit %s after the refusal",
		async how => {
			const { session, requests } = createSession({
				respond: (current, count) => (count > 1 ? reply("Answered") : refuse(current)),
			});
			await session.prompt("Answer").catch(() => {});
			await session.waitForIdle();
			expect(requests).toHaveLength(1);

			if (how === "retry") expect(await session.retry()).toBe(true);
			else if (how === "resume") await session.resume();
			else {
				session.agent.appendMessage({ role: "user", content: "The answer, given again", timestamp: Date.now() });
				session.resumeAfterAskReanswer();
			}
			await session.waitForIdle();

			expect(requests).toHaveLength(2);
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			if (how === "resume") {
				const userTurns = requests.map(request => request.split('"role":"user"').length);
				expect(userTurns[1]).toBe(userTurns[0]);
			}
		},
	);

	// A next-turn message an extension relays from outside the session (`origin: "outside"`) is input, not an automatic
	// continuation: sent while the run streams, its hidden turn starts as a fresh run after that run is refused.
	// Failure mode: the refusal drops the relayed message's turn with the automatic ones.
	it("starts the hidden turn of a next-turn message from outside the session sent before the refusal", async () => {
		const { session, requests } = createSession({
			respond: async (current, count) => {
				if (count > 1) return reply("Relayed");
				await current.sendCustomMessage(
					{ customType: "relay", content: "A relayed request", display: false, attribution: "user" },
					{ deliverAs: "nextTurn", triggerTurn: true, origin: "outside" },
				);
				return refuse(current);
			},
		});

		await session.prompt("Answer").catch(() => {});
		await session.waitForIdle();

		expect({ requests: requests.length, relayed: requests[1]?.includes("A relayed request") }).toEqual({
			requests: 2,
			relayed: true,
		});
	});

	// The same relayed message after an extension's own next-turn trigger in the same run: the relayed trigger takes its
	// own turn, which carries both messages. Failure mode: it rides the automatic trigger's turn, which the refusal drops.
	it("starts the relayed message's turn when an automatic next-turn trigger came first", async () => {
		const { session, requests } = createSession({
			respond: async (current, count) => {
				if (count > 1) return reply("Relayed");
				await current.sendCustomMessage(
					{ customType: "note", content: "An extension's note", display: false, attribution: "agent" },
					{ deliverAs: "nextTurn", triggerTurn: true },
				);
				await current.sendCustomMessage(
					{ customType: "relay", content: "A relayed request", display: false, attribution: "user" },
					{ deliverAs: "nextTurn", triggerTurn: true, origin: "outside" },
				);
				return refuse(current);
			},
		});

		await session.prompt("Answer").catch(() => {});
		await session.waitForIdle();

		expect({
			requests: requests.length,
			relayed: requests[1]?.includes("A relayed request"),
			note: requests[1]?.includes("An extension's note"),
		}).toEqual({ requests: 2, relayed: true, note: true });
	});

	// An extension's next-turn message (no origin) and a message a tool defers are input the session queued itself: sent
	// while the run streams, their hidden turn would start once that run ends. Failure mode: it starts after the refusal.
	it.each(["an extension's next-turn message", "a tool's deferred message"] as const)(
		"starts no hidden turn for %s sent before the refusal",
		async kind => {
			const { session, requests } = createSession({
				respond: async (current, count) => {
					if (count > 1) return reply("Noted");
					if (kind === "a tool's deferred message") {
						current.queueDeferredMessage({
							role: "custom",
							customType: "deferred",
							content: "A deferred note",
							display: false,
							attribution: "agent",
							timestamp: Date.now(),
						});
					} else {
						await current.sendCustomMessage(
							{ customType: "deferred", content: "A deferred note", display: false, attribution: "agent" },
							{ deliverAs: "nextTurn", triggerTurn: true },
						);
					}
					return refuse(current);
				},
			});

			await session.prompt("Answer").catch(() => {});
			await session.waitForIdle();

			expect(requests).toHaveLength(1);
		},
	);

	/**
	 * A session whose first request is refused, with an extension that sends `NOTE` through `pi.sendMessage` with
	 * `triggerTurn`: synchronously from its `agent_end` listener as the refused run ends, from its `/again` command
	 * after that, or from a timer that command leaves behind. The extension's actions are the print and RPC hosts'.
	 */
	async function refusedWithSender(sender: "agent_end listener" | "command" | "timer of a command") {
		const NOTE = "An extension's turn";
		const sessionManager = SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		let armed = false;
		const timerSent = Promise.withResolvers<void>();
		const extension = await loadExtensionFromFactory(
			pi => {
				const send = () =>
					pi.sendMessage({ customType: "extension-turn", content: NOTE, display: false }, { triggerTurn: true });
				pi.on("agent_end", () => {
					if (sender !== "agent_end listener" || !armed) return;
					armed = false;
					void send();
				});
				pi.registerCommand("again", {
					handler: async () => {
						if (sender === "command") {
							await send();
							return;
						}
						// Left behind: the timer fires once the handler has returned.
						setTimeout(() => void send().finally(() => timerSent.resolve()), 0);
					},
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"extension-turns",
		);
		const { session, requests } = createSession({
			sessionManager,
			extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry),
			respond: (target, count) => (count === 1 ? refuse(target) : reply("Answered")),
		});
		await initializeExtensions(session, {
			mode: "rpc",
			drainSends: false,
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});
		armed = true;
		await session.prompt("Answer").catch(() => {});
		await session.waitForIdle();
		if (sender !== "agent_end listener") {
			await session.prompt("/again");
			if (sender === "timer of a command") await timerSent.promise;
		}
		await session.waitForIdle();
		return { session, requests, NOTE };
	}

	// An extension's `agent_end` listener that sends with `triggerTurn` once the refused run is over asks for an
	// automatic continuation of that run: the message waits for the next explicit prompt. A timer a command left
	// behind, firing after the command returned, is no longer the user's command. Failure mode: the send starts a
	// new run after the refusal.
	it.each(["agent_end listener", "timer of a command"] as const)(
		"holds a triggerTurn message from a %s after the refused run for the next explicit prompt",
		async sender => {
			const { session, requests, NOTE } = await refusedWithSender(sender);
			expect(requests).toHaveLength(1);

			await session.prompt("Go on");
			await session.waitForIdle();
			expect({ requests: requests.length, carried: requests[1]?.includes(NOTE) }).toEqual({
				requests: 2,
				carried: true,
			});
		},
	);

	// Control: a command the user invoked is new input after the refusal; what it sends while it runs starts a fresh run.
	it("starts a fresh run for an idle triggerTurn message a user-invoked command sends after the refusal", async () => {
		const { requests, NOTE } = await refusedWithSender("command");
		expect({ requests: requests.length, carried: requests[1]?.includes(NOTE) }).toEqual({
			requests: 2,
			carried: true,
		});
	});

	// A peer's IRC message and a finished job's result that arrive after the refusal start a fresh run (plan v88); the
	// refused run's TTSR notice, which the agent queued itself, stays out of it. The IRC wake starts its run directly,
	// without the scheduled drain. Failure mode: the notice rides the fresh run (or a drain of its own sends it).
	it.each(["a peer's IRC message", "a finished background job"] as const)(
		"keeps the refused run's TTSR notice out of the fresh run %s starts",
		async wake => {
			collapseSettleDelays();
			const { session, requests } = createSession({
				ttsrManager: ttsr("never"),
				tools: [noteTool],
				respond: (current, count) => {
					if (count === 2) return refuse(current);
					return count > 2 ? reply("Woken") : unwrapThenNote();
				},
			});
			await session.prompt("Write some Rust code").catch(() => {});
			await session.waitForIdle();

			if (wake === "a peer's IRC message") {
				await session.deliverIrcMessage({
					id: "m1",
					from: "peer",
					to: MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
			} else {
				await session.queueLaunchCompletion({
					event: "daemon-completed",
					completionId: "job-completion",
					owner: session.sessionManager.getSessionId(),
					daemon: {
						name: "worker",
						id: "daemon-id",
						state: "exited",
						createdAt: 1,
						startedAt: 1,
						exitedAt: 2,
						exitCode: 0,
					},
				});
			}
			await session.waitForIdle();

			expect({
				requests: requests.length,
				woke: requests[2]?.includes(wake === "a peer's IRC message" ? "ping" : "worker"),
				notice: requests.some(request => request.includes(RULE_TEXT)),
			}).toEqual({ requests: 3, woke: true, notice: false });
		},
	);

	// A stream guard aborts the response and schedules a recovery turn that waits for the run's end; the run accepts its
	// refusal after the guard scheduled it. Failure mode: the recovery turn sends a second request after the refusal.
	it("starts no Gemini header-runaway reminder turn after the run accepts its refusal", async () => {
		const gemini = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" }).model;
		const { session, requests } = createSession({
			model: gemini,
			settings: {
				"advisor.enabled": false,
				"model.loopGuard.enabled": true,
				"model.loopGuard.toolCallReminder": true,
			},
			respond: (current, count, target, _context, options) => {
				if (count > 1) return reply("Acted");
				const recordRefusal = current.primaryRunRefusalRecorder();
				options?.signal?.addEventListener("abort", () => queueMicrotask(() => recordRefusal(REFUSAL)), {
					once: true,
				});
				return headerRunaway(target, options?.signal);
			},
		});

		await session.prompt("Do the task").catch(() => {});
		await session.waitForIdle();

		expect(requests).toHaveLength(1);
	});

	it("starts no streaming-edit recovery turn after the run accepts its refusal", async () => {
		await Bun.write(tempDir.join("sample.txt"), "alpha\n");
		const settings = { "edit.mode": "patch", "edit.streamingAbort": true, "advisor.enabled": false };
		const toolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			enableLsp: false,
			settings: Settings.isolated(settings),
			getArtifactsDir: () => null,
			getSessionId: () => null,
			getPlanModeState: () => undefined,
		} as unknown as ToolSession;
		const editTool = new EditTool(toolSession, "patch") as AgentTool;
		const editModel = createMockModel({ provider: "anthropic", id: "claude-streaming-edit-refusal" }).model;
		const { session, requests } = createSession({
			model: editModel,
			settings,
			tools: [editTool],
			registerTools: true,
			respond: (current, count, target, _context, options) => {
				if (count > 1) return reply("Recovered");
				const recordRefusal = current.primaryRunRefusalRecorder();
				options?.signal?.addEventListener("abort", () => queueMicrotask(() => recordRefusal(REFUSAL)), {
					once: true,
				});
				return failingEditPreview(target, {
					path: "sample.txt",
					edits: [{ diff: "@@\n-missing\n+replacement\n" }],
				});
			},
		});

		await session.prompt("Fix sample.txt").catch(() => {});
		await session.waitForIdle();

		expect(requests).toHaveLength(1);
	}, 20_000);

	/**
	 * A session whose first request calls {@link noteTool} with a prompt over the mid-run compaction threshold. With
	 * `refuse`, the run accepts its refusal as an agent listener hears the turn's `turn_end`: the loop has ended the
	 * turn's tool batch and runs its turn-end hook by then.
	 */
	async function midRunCompactionCase(refuse: boolean) {
		let recordRefusal: ((value: unknown) => void) | undefined;
		const sessionManager = SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				// A compaction that gets this far makes no summary request.
				pi.on("session_before_compact", async event => ({
					compaction: {
						summary: "compacted",
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"mid-run-compaction",
		);
		const { session, requests } = createSession({
			sessionManager,
			extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry),
			tools: [noteTool],
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 100_000,
				"compaction.midTurnEnabled": true,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": false,
			},
			respond: (current, count) => {
				if (count > 1) return reply("Noted");
				recordRefusal = current.primaryRunRefusalRecorder();
				const stream = new AssistantMessageEventStream();
				const call: ToolCall = { type: "toolCall", id: "call_note", name: "note", arguments: {} };
				const base = assistant([call], "toolUse");
				const message = { ...base, usage: { ...base.usage, input: 190_000, totalTokens: 190_000 } };
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant([]) });
					stream.push({ type: "done", reason: "toolUse", message });
				});
				return stream;
			},
		});
		let compactions = 0;
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") compactions++;
		});
		session.agent.subscribe(event => {
			if (refuse && event.type === "turn_end" && event.toolResults.length > 0) recordRefusal?.(REFUSAL);
		});
		await session.prompt("Take a note").catch(() => {});
		await session.waitForIdle();
		return { requests: requests.length, compactions };
	}

	// Mid-run maintenance that resumes after the run accepted its refusal starts no compaction for that run. Failure
	// mode: a compaction starts after the refusal.
	it("starts no mid-run compaction once the run accepts its refusal at the turn's end", async () => {
		expect(await midRunCompactionCase(true)).toEqual({ requests: 1, compactions: 0 });
	});

	// Control: the same turn of a run that accepted no refusal compacts mid-run and goes on.
	it("compacts mid-run over the threshold when the run accepted no refusal", async () => {
		expect(await midRunCompactionCase(false)).toEqual({ requests: 2, compactions: 1 });
	});

	/**
	 * A session whose first request is refused, with an extension that calls `ctx.compact()` once that run is over:
	 * from its `agent_end` listener, from its `/shrink` command, or from a timer that command leaves behind. The
	 * extension's actions are the print and RPC hosts'. `compactions` counts the manual compactions that started.
	 */
	async function refusedWithCompactor(caller: "agent_end listener" | "command" | "timer of a command") {
		const sessionManager = SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		let armed = false;
		const timerRan = Promise.withResolvers<void>();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("agent_end", (_event, ctx) => {
					if (caller !== "agent_end listener" || !armed) return;
					armed = false;
					void ctx.compact().catch(() => {});
				});
				pi.registerCommand("shrink", {
					handler: async (_args, ctx) => {
						if (caller === "command") {
							await ctx.compact().catch(() => {});
							return;
						}
						// Left behind: the timer fires once the handler has returned.
						setTimeout(
							() =>
								void ctx
									.compact()
									.catch(() => {})
									.finally(() => timerRan.resolve()),
							0,
						);
					},
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"extension-compactions",
		);
		const { session, requests } = createSession({
			sessionManager,
			extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry),
			respond: (target, count) => (count === 1 ? refuse(target) : reply("Answered")),
		});
		await initializeExtensions(session, {
			mode: "rpc",
			drainSends: false,
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});
		let compactions = 0;
		session.subscribe(event => {
			if (event.type === "manual_compaction_start") compactions++;
		});
		armed = true;
		await session.prompt("Answer").catch(() => {});
		await session.waitForIdle();
		if (caller !== "agent_end listener") {
			await session.prompt("/shrink");
			if (caller === "timer of a command") await timerRan.promise;
		}
		await session.waitForIdle();
		return { session, requests, compactions: () => compactions };
	}

	// An extension's compaction from a listener, or from a timer a command left behind, once the refused run is over is
	// an automatic act of that run: it starts nothing until the next explicit request. Failure mode: a compaction
	// starts after the refusal.
	it.each(["agent_end listener", "timer of a command"] as const)(
		"starts no extension compaction from a %s after the refused run",
		async caller => {
			const { compactions } = await refusedWithCompactor(caller);
			expect(compactions()).toBe(0);
		},
	);

	// Control: a command the user invoked is new input after the refusal; the compaction it asks for runs.
	it("runs the compaction a user-invoked command asks for after the refusal", async () => {
		const { compactions } = await refusedWithCompactor("command");
		expect(compactions()).toBe(1);
	});

	// Control: a person's or an RPC client's compaction is explicit, and runs after the refusal.
	it("runs an explicit compaction after the refusal", async () => {
		const { session } = createSession({
			respond: (target, count) => (count === 1 ? refuse(target) : reply("Answered")),
		});
		let compactions = 0;
		session.subscribe(event => {
			if (event.type === "manual_compaction_start") compactions++;
		});
		await session.prompt("Answer").catch(() => {});
		await session.waitForIdle();
		await session.compact(undefined, { origin: "outside" }).catch(() => {});
		expect(compactions).toBe(1);
	});

	/**
	 * A session with idle maintenance (the recap after one idle second) whose first request answers with text, unless
	 * `refuse`: then the run accepts its refusal as the session hears that text, and the turn keeps it. The recap's
	 * side turn is replaced, so `recaps` counts the recaps that started. `idleCompactions` counts idle compactions.
	 */
	async function idleMaintenanceCase(refuse: boolean) {
		let recordRefusal: ((value: unknown) => void) | undefined;
		const { session, requests } = createSession({
			settings: { "recap.enabled": true, "recap.idleSeconds": 1, "compaction.methodOrder": ["soft"] },
			respond: (current, count) => {
				if (count === 1 && refuse) recordRefusal = current.primaryRunRefusalRecorder();
				const text = "Answered with text";
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant([]) });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: text,
						partial: assistant([{ type: "text", text }]),
					});
					stream.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text }]) });
				});
				return stream;
			},
		});
		session.subscribe(event => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
				recordRefusal?.(REFUSAL);
		});
		let idleCompactions = 0;
		session.subscribe(event => {
			if (event.type === "auto_compaction_start" && event.reason === "idle") idleCompactions++;
		});
		const recap = vi
			.spyOn(session, "runEphemeralTurn")
			.mockResolvedValue({ replyText: "" } as Awaited<ReturnType<AgentSession["runEphemeralTurn"]>>);
		session.enableIdleMaintenance();
		await session.prompt("Answer").catch(() => {});
		await session.waitForIdle();
		return { session, requests, recaps: () => recap.mock.calls.length, idleCompactions: () => idleCompactions };
	}

	// The idle recap that a refused run's end arms is an automatic act of that run: it waits for the next explicit
	// request, whose run ends the hold. Failure mode: the recap's side request starts after the refusal.
	it("starts no idle recap after the refused run until the next explicit request", async () => {
		const { session, recaps } = await idleMaintenanceCase(true);
		await Bun.sleep(1_500);
		expect(recaps()).toBe(0);

		await session.prompt("Go on");
		await session.waitForIdle();
		await Bun.sleep(1_500);
		expect(recaps()).toBe(1);
	});

	// Control: the recap of a run that accepted no refusal starts after the idle second.
	it("starts the idle recap after an answered run", async () => {
		const { recaps } = await idleMaintenanceCase(false);
		await Bun.sleep(1_500);
		expect(recaps()).toBe(1);
	});

	// Idle compaction after the refused run is an automatic act of that run, as is every automatic compaction: none
	// starts until the next explicit request. Failure mode: the idle compaction starts after the refusal.
	it("starts no idle compaction after the refused run", async () => {
		const { session, idleCompactions } = await idleMaintenanceCase(true);
		await session.runIdleCompaction();
		expect(idleCompactions()).toBe(0);
	});

	// Control: idle compaction after an answered run starts.
	it("starts idle compaction after an answered run", async () => {
		const { session, idleCompactions } = await idleMaintenanceCase(false);
		await session.runIdleCompaction();
		expect(idleCompactions()).toBe(1);
	});
});
