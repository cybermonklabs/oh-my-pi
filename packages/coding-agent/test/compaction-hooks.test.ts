/**
 * Tests for compaction hook events (before_compact / compact).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Message } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	HookRunner,
	type LoadedHook,
	type SessionBeforeCompactEvent,
	type SessionCompactEvent,
	type SessionEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/hooks";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createScriptedBackend, SCRIPTED_API_KEY, scriptedSessionModel } from "./utilities";

describe("Compaction hooks", () => {
	let session: AgentSession;
	let tempDir: string;
	let hookRunner: HookRunner;
	let capturedEvents: SessionEvent[];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `omp-compaction-hooks-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		capturedEvents = [];
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		if (tempDir && fs.existsSync(tempDir)) {
			removeSyncWithRetries(tempDir);
		}
	});

	function createHook(
		onBeforeCompact?: (event: SessionBeforeCompactEvent) => { cancel?: boolean; compaction?: any } | undefined,
		onCompact?: (event: SessionCompactEvent) => void,
	): LoadedHook {
		const handlers = new Map<string, ((event: any, ctx: any) => Promise<any>)[]>();

		handlers.set("session_before_compact", [
			async (event: SessionBeforeCompactEvent) => {
				capturedEvents.push(event);
				if (onBeforeCompact) {
					return onBeforeCompact(event);
				}
				return undefined;
			},
		]);

		handlers.set("session_compact", [
			async (event: SessionCompactEvent) => {
				capturedEvents.push(event);
				if (onCompact) {
					onCompact(event);
				}
				return undefined;
			},
		]);

		return {
			path: "test-hook",
			resolvedPath: "/test/test-hook.ts",
			handlers,
			messageRenderers: new Map(),
			commands: new Map(),
			setSendMessageHandler: () => {},
			setAppendEntryHandler: () => {},
		};
	}

	async function createSession(hooks: LoadedHook[]) {
		const toolSession: ToolSession = {
			cwd: tempDir,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		};
		const tools = await createTools(toolSession);
		const backend = createScriptedBackend();
		const agent = new Agent({
			getApiKey: () => SCRIPTED_API_KEY,
			streamFn: backend.stream,
			initialState: {
				model: scriptedSessionModel(),
				systemPrompt: ["You are a helpful assistant. Be concise."],
				tools,
			},
		});

		const sessionManager = SessionManager.create(tempDir, tempDir);
		// A one- or two-turn session fits in the default recent-history budget, which leaves nothing to compact.
		// One method, so a compaction is one hook round: a method that fails falls back to the next one in
		// compaction.methodOrder, which asks session_before_compact again for its own preparation.
		const settings = Settings.isolated({ "compaction.keepRecentTokens": 1, "compaction.methodOrder": ["soft"] });
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.keys.setRuntime("anthropic", SCRIPTED_API_KEY);
		const modelRegistry = new ModelRegistry(authStorage);

		hookRunner = new HookRunner(hooks, tempDir, sessionManager, modelRegistry);
		hookRunner.initialize({
			getModel: () => session.model,
			sendMessageHandler: async () => {},
			appendEntryHandler: async () => {},
			uiContext: {
				select: async () => undefined,
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
				setStatus: () => {},
				custom: async () => undefined as never,
				setEditorText: () => {},
				getEditorText: () => "",
				editor: async () => undefined,
				get theme() {
					return theme;
				},
			},
			hasUI: false,
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			extensionRunner: hookRunner as any,
			modelRegistry,
			sideStreamFn: backend.stream,
		});

		return session;
	}

	it("should emit before_compact and compact events", async () => {
		const hook = createHook();
		await createSession([hook]);

		await session.prompt("What is 2+2? Reply with just the number.");
		await session.agent.waitForIdle();

		await session.prompt("What is 3+3? Reply with just the number.");
		await session.agent.waitForIdle();

		await session.compact();

		const beforeCompactEvents = capturedEvents.filter(
			(e): e is SessionBeforeCompactEvent => e.type === "session_before_compact",
		);
		const compactEvents = capturedEvents.filter((e): e is SessionCompactEvent => e.type === "session_compact");

		expect(beforeCompactEvents.length).toBe(1);
		expect(compactEvents.length).toBe(1);

		const beforeEvent = beforeCompactEvents[0];
		expect(beforeEvent.preparation).toBeDefined();
		expect(beforeEvent.preparation.messagesToSummarize).toBeDefined();
		expect(beforeEvent.preparation.turnPrefixMessages).toBeDefined();
		expect(typeof beforeEvent.preparation.isSplitTurn).toBe("boolean");
		expect(beforeEvent.branchEntries).toBeDefined();
		// sessionManager, modelRegistry, and model are now on ctx, not event

		const afterEvent = compactEvents[0];
		expect(afterEvent.compactionEntry).toBeDefined();
		expect(afterEvent.fromExtension).toBe(false);
	}, 120000);

	it("should allow hooks to cancel compaction", async () => {
		const hook = createHook(() => ({ cancel: true }));
		await createSession([hook]);

		await session.prompt("What is 2+2? Reply with just the number.");
		await session.agent.waitForIdle();

		await expect(session.compact()).rejects.toThrow("Compaction cancelled");

		const compactEvents = capturedEvents.filter(e => e.type === "session_compact");
		expect(compactEvents.length).toBe(0);
	}, 120000);

	it("should allow hooks to provide custom compaction", async () => {
		const customSummary = "Custom summary from hook";

		const hook = createHook(event => {
			if (event.type === "session_before_compact") {
				return {
					compaction: {
						summary: customSummary,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
					},
				};
			}
			return undefined;
		});
		await createSession([hook]);

		await session.prompt("What is 2+2? Reply with just the number.");
		await session.agent.waitForIdle();

		await session.prompt("What is 3+3? Reply with just the number.");
		await session.agent.waitForIdle();

		const result = await session.compact();

		expect(result.summary).toBe(customSummary);

		const compactEvents = capturedEvents.filter(e => e.type === "session_compact");
		expect(compactEvents.length).toBe(1);

		const afterEvent = compactEvents[0];
		if (afterEvent.type === "session_compact") {
			expect(afterEvent.compactionEntry.summary).toBe(customSummary);
			expect(afterEvent.fromExtension).toBe(true);
		}
	}, 120000);

	it("should continue with default compaction if hook throws error", async () => {
		const throwingHook: LoadedHook = {
			path: "throwing-hook",
			resolvedPath: "/test/throwing-hook.ts",
			handlers: new Map<string, ((event: any, ctx: any) => Promise<any>)[]>([
				[
					"session_before_compact",
					[
						async (event: SessionBeforeCompactEvent) => {
							capturedEvents.push(event);
							throw new Error("Hook intentionally throws");
						},
					],
				],
				[
					"session_compact",
					[
						async (event: SessionCompactEvent) => {
							capturedEvents.push(event);
							return undefined;
						},
					],
				],
			]),
			messageRenderers: new Map(),
			commands: new Map(),
			setSendMessageHandler: () => {},
			setAppendEntryHandler: () => {},
		};

		await createSession([throwingHook]);

		await session.prompt("What is 2+2? Reply with just the number.");
		await session.agent.waitForIdle();

		const result = await session.compact();

		expect(result.summary).toBeDefined();

		const compactEvents = capturedEvents.filter((e): e is SessionCompactEvent => e.type === "session_compact");
		expect(compactEvents.length).toBe(1);
		expect(compactEvents[0].fromExtension).toBe(false);
	}, 120000);

	it("should call multiple hooks in order", async () => {
		const callOrder: string[] = [];

		const hook1: LoadedHook = {
			path: "hook1",
			resolvedPath: "/test/hook1.ts",
			handlers: new Map<string, ((event: any, ctx: any) => Promise<any>)[]>([
				[
					"session_before_compact",
					[
						async () => {
							callOrder.push("hook1-before");
							return undefined;
						},
					],
				],
				[
					"session_compact",
					[
						async () => {
							callOrder.push("hook1-after");
							return undefined;
						},
					],
				],
			]),
			messageRenderers: new Map(),
			commands: new Map(),
			setSendMessageHandler: () => {},
			setAppendEntryHandler: () => {},
		};

		const hook2: LoadedHook = {
			path: "hook2",
			resolvedPath: "/test/hook2.ts",
			handlers: new Map<string, ((event: any, ctx: any) => Promise<any>)[]>([
				[
					"session_before_compact",
					[
						async () => {
							callOrder.push("hook2-before");
							return undefined;
						},
					],
				],
				[
					"session_compact",
					[
						async () => {
							callOrder.push("hook2-after");
							return undefined;
						},
					],
				],
			]),
			messageRenderers: new Map(),
			commands: new Map(),
			setSendMessageHandler: () => {},
			setAppendEntryHandler: () => {},
		};

		await createSession([hook1, hook2]);

		await session.prompt("What is 2+2? Reply with just the number.");
		await session.agent.waitForIdle();

		await session.compact();

		expect(callOrder).toEqual(["hook1-before", "hook2-before", "hook1-after", "hook2-after"]);
	}, 120000);

	it("should use hook compaction even with different values", async () => {
		const customSummary = "Custom summary with modified values";

		const hook = createHook(event => {
			if (event.type === "session_before_compact") {
				return {
					compaction: {
						summary: customSummary,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: 999,
					},
				};
			}
			return undefined;
		});
		await createSession([hook]);

		await session.prompt("What is 2+2? Reply with just the number.");
		await session.agent.waitForIdle();

		const result = await session.compact();

		expect(result.summary).toBe(customSummary);
		expect(result.tokensBefore).toBe(999);
	}, 120000);
});

/**
 * The hooks of a manual `/compact` whose method fails, through the real HookRunner and with the summarizer stubbed (no
 * model call): each method the command tries runs every `session_before_compact` handler again, in hook order, with
 * that method's preparation, and the command reports one `session_compact`.
 */
describe("Compaction hooks across a method fallback", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			authStorage?.close();
			vi.restoreAllMocks();
			session = undefined;
			authStorage = undefined;
		}
	});

	/** A hook named `name` whose before-handler logs `name-before:<strategy>/<remoteEnabled>` and returns `answer`. */
	function loggingHook(
		name: string,
		log: string[],
		answer: (event: SessionBeforeCompactEvent) => unknown = () => undefined,
	): LoadedHook {
		return {
			path: name,
			resolvedPath: `/test/${name}.ts`,
			handlers: new Map<string, LoadedHook["handlers"] extends Map<string, infer H> ? H : never>([
				[
					"session_before_compact",
					[
						async (args: unknown) => {
							// The runner calls a session_before_compact handler with that event.
							const event = args as SessionBeforeCompactEvent;
							const settings = event.preparation.settings;
							log.push(`${name}-before:${settings.strategy}/${settings.remoteEnabled}`);
							return answer(event);
						},
					],
				],
				[
					"session_compact",
					[
						async (args: unknown) => {
							// The runner calls a session_compact handler with that event.
							const event = args as SessionCompactEvent;
							log.push(`${name}-after:${event.fromExtension ? "extension" : "default"}`);
							return undefined;
						},
					],
				],
			]),
			messageRenderers: new Map(),
			commands: new Map(),
			setSendMessageHandler: () => {},
			setAppendEntryHandler: () => {},
		};
	}

	/** A two-turn session on a vision model, its hooks run by a real HookRunner. */
	async function createFallbackSession(hooks: LoadedHook[], settings: Record<string, unknown>) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-6");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const sessionManager = SessionManager.inMemory();
		const assistant = (text: string): Message => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 1000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({ role: "user", content: "first request", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("first answer"));
		sessionManager.appendMessage({ role: "user", content: "second request", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("second answer"));
		const hookRunner = new HookRunner(hooks, os.tmpdir(), sessionManager, modelRegistry);
		hookRunner.initialize({
			getModel: () => session?.model,
			sendMessageHandler: async () => {},
			appendEntryHandler: async () => {},
			uiContext: {
				select: async () => undefined,
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
				setStatus: () => {},
				custom: async () => undefined as never,
				setEditorText: () => {},
				getEditorText: () => "",
				editor: async () => undefined,
				get theme() {
					return theme;
				},
			},
			hasUI: false,
		});
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated({ "compaction.keepRecentTokens": 1, ...settings }),
			extensionRunner: hookRunner as never,
			modelRegistry,
		});
		return { session, sessionManager };
	}

	it("runs every before-handler again, in hook order, for the method snapcompact falls back to, and one compact event", async () => {
		const log: string[] = [];
		const { session } = await createFallbackSession([loggingHook("h1", log), loggingHook("h2", log)], {
			"compaction.methodOrder": ["snapcompact", "soft"],
		});
		const summarize = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "llm summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 42,
		}));

		const result = await session.compact();

		// A two-turn session is cheaper as text than as frames, so snapcompact fails and soft runs.
		expect(log).toEqual([
			"h1-before:snapcompact/false",
			"h2-before:snapcompact/false",
			"h1-before:context-full/false",
			"h2-before:context-full/false",
			"h1-after:default",
			"h2-after:default",
		]);
		expect(result.summary).toBe("llm summary");
		expect(summarize).toHaveBeenCalledTimes(1);
	});

	it("ends the fallback with a compaction a hook returns on the fallback method's round", async () => {
		const log: string[] = [];
		const hook = loggingHook("h1", log, event =>
			event.preparation.settings.strategy === "snapcompact"
				? undefined
				: {
						compaction: {
							summary: "hook summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					},
		);
		const { session, sessionManager } = await createFallbackSession([hook], {
			"compaction.methodOrder": ["snapcompact", "soft", "remote"],
			"compaction.remoteEndpoint": "http://127.0.0.1:9/never-called",
		});
		const summarize = vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
			throw new Error("the summarizer runs only when no hook supplies the compaction");
		});

		const result = await session.compact();

		expect(result.summary).toBe("hook summary");
		expect(log).toEqual(["h1-before:snapcompact/false", "h1-before:context-full/false", "h1-after:extension"]);
		expect(summarize).not.toHaveBeenCalled();
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
	});

	it("tells remote from soft by remoteEnabled when a failed remote round falls back to soft", async () => {
		const log: string[] = [];
		const { session } = await createFallbackSession([loggingHook("h1", log)], {
			"compaction.methodOrder": ["remote", "soft"],
			"compaction.remoteEndpoint": "http://127.0.0.1:9/never-called",
		});
		const summarize = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			if (preparation.settings.remoteEnabled) throw new Error("remote compaction endpoint refused the request");
			return { summary: "soft summary", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: 42 };
		});

		const result = await session.compact();

		expect(log).toEqual(["h1-before:context-full/true", "h1-before:context-full/false", "h1-after:default"]);
		expect(result.summary).toBe("soft summary");
		expect(summarize).toHaveBeenCalledTimes(2);
	});
});
