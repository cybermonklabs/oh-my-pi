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
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
}) {
	const requests: string[] = [];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: options.tools ?? [] },
		convertToLlm,
		streamFn: (target, context, streamOptions) => {
			requests.push(JSON.stringify(context.messages));
			return options.respond(created, requests.length, target, context, streamOptions);
		},
	});
	const created = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		}),
		modelRegistry,
		ttsrManager: options.ttsrManager,
		extensionRunner: options.extensionRunner,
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
		const noteTool: AgentTool = {
			name: "note",
			label: "Note",
			description: "Take a note",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "noted" }] }),
		};
		const call: ToolCall = { type: "toolCall", id: "call_note", name: "note", arguments: {} };
		const text = "let val = result.unwrap()";
		const { session, requests } = createSession({
			ttsrManager: ttsr("never"),
			tools: [noteTool],
			respond: (current, count) => {
				if (count === 2) return refuse(current);
				if (count > 2) return reply("Noted");
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant([]) });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: text,
						partial: assistant([{ type: "text", text }]),
					});
					stream.push({
						type: "done",
						reason: "toolUse",
						message: assistant([{ type: "text", text }, call], "toolUse"),
					});
				});
				return stream;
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

	// Control: an explicit continue of the host after the refusal starts a fresh run.
	it.each(["retry", "resume"] as const)("starts a fresh run for an explicit %s after the refusal", async how => {
		const { session, requests } = createSession({
			respond: (current, count) => (count > 1 ? reply("Answered") : refuse(current)),
		});
		await session.prompt("Answer").catch(() => {});
		await session.waitForIdle();
		expect(requests).toHaveLength(1);

		if (how === "retry") expect(await session.retry()).toBe(true);
		else await session.resume();
		await session.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});
});
