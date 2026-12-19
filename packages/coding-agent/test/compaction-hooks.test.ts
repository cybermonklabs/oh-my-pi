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
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createScriptedBackend, SCRIPTED_CREDENTIAL, scriptedSessionModel } from "./utilities";

type BeforeCompactResult = { cancel?: boolean; compaction?: unknown } | undefined;

describe("Compaction hooks", () => {
	let session: AgentSession;
	let tempDir: string;
	let capturedEvents: SessionEvent[];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `omp-compaction-hooks-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		capturedEvents = [];
	});

	afterEach(async () => {
		await session?.dispose();
		removeSyncWithRetries(tempDir);
	});

	function createHook(
		name: string,
		onBeforeCompact: (event: SessionBeforeCompactEvent) => BeforeCompactResult = () => undefined,
		onCompact: (event: SessionCompactEvent) => void = () => {},
	): LoadedHook {
		return {
			path: name,
			resolvedPath: `/test/${name}.ts`,
			handlers: new Map<string, ((event: never) => Promise<unknown>)[]>([
				[
					"session_before_compact",
					[
						async (event: SessionBeforeCompactEvent) => {
							capturedEvents.push(event);
							return onBeforeCompact(event);
						},
					],
				],
				[
					"session_compact",
					[
						async (event: SessionCompactEvent) => {
							capturedEvents.push(event);
							onCompact(event);
						},
					],
				],
			]),
			messageRenderers: new Map(),
			commands: new Map(),
			setSendMessageHandler: () => {},
			setAppendEntryHandler: () => {},
		} as unknown as LoadedHook;
	}

	async function createSession(hooks: LoadedHook[], prompts = 1) {
		// A one- or two-turn session fits in the default recent-history budget, which leaves nothing to compact.
		// One method, so a compaction is one hook round: a method that fails falls back to the next one in
		// compaction.methodOrder, which asks session_before_compact again for its own preparation.
		const settings = Settings.isolated({ "compaction.keepRecentTokens": 1, "compaction.methodOrder": ["soft"] });
		const backend = createScriptedBackend();
		const agent = new Agent({
			getApiKey: () => SCRIPTED_CREDENTIAL,
			streamFn: backend.stream,
			initialState: {
				model: scriptedSessionModel(),
				systemPrompt: ["You are a helpful assistant. Be concise."],
				tools: [],
			},
		});
		const sessionManager = SessionManager.create(tempDir, tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.keys.setRuntime("anthropic", SCRIPTED_CREDENTIAL);
		const modelRegistry = new ModelRegistry(authStorage);
		const hookRunner = new HookRunner(hooks, tempDir, sessionManager, modelRegistry);
		hookRunner.initialize({
			getModel: () => session.model,
			sendMessageHandler: async () => {},
			appendEntryHandler: async () => {},
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			extensionRunner: hookRunner as never,
			modelRegistry,
			sideStreamFn: backend.stream,
		});
		for (let i = 1; i <= prompts; i++) {
			await session.prompt(`What is ${i}+${i}? Reply with just the number.`);
			await session.agent.waitForIdle();
		}
	}

	const compactEvents = () => capturedEvents.filter((e): e is SessionCompactEvent => e.type === "session_compact");

	it("emits before_compact then compact events to every hook in order", async () => {
		const callOrder: string[] = [];
		const ordered = (name: string) =>
			createHook(
				name,
				() => void callOrder.push(`${name}-before`),
				() => callOrder.push(`${name}-after`),
			);
		await createSession([ordered("hook1"), ordered("hook2")], 2);
		await session.compact();

		expect(callOrder).toEqual(["hook1-before", "hook2-before", "hook1-after", "hook2-after"]);
		const before = capturedEvents.find((e): e is SessionBeforeCompactEvent => e.type === "session_before_compact");
		expect(Array.isArray(before?.preparation.messagesToSummarize)).toBe(true);
		expect(typeof before?.preparation.isSplitTurn).toBe("boolean");
		expect(compactEvents().map(e => e.fromExtension)).toEqual([false, false]);
	}, 120000);

	it("lets hooks cancel compaction", async () => {
		await createSession([createHook("test-hook", () => ({ cancel: true }))]);
		await expect(session.compact()).rejects.toThrow("Compaction cancelled");
		expect(compactEvents()).toHaveLength(0);
	}, 120000);

	it("uses hook-provided compaction values verbatim", async () => {
		const summary = "Custom summary from hook";
		const hook = createHook("test-hook", event => ({
			compaction: { summary, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 999 },
		}));
		await createSession([hook], 2);

		const result = await session.compact();

		expect(result.summary).toBe(summary);
		expect(result.tokensBefore).toBe(999);
		expect(compactEvents()).toHaveLength(1);
		expect(compactEvents()[0].compactionEntry.summary).toBe(summary);
		expect(compactEvents()[0].fromExtension).toBe(true);
	}, 120000);

	it("falls back to default compaction if a hook throws", async () => {
		const hook = createHook("throwing-hook", () => {
			throw new Error("Hook intentionally throws");
		});
		await createSession([hook]);

		const result = await session.compact();

		expect(typeof result.summary).toBe("string");
		expect(compactEvents()).toHaveLength(1);
		expect(compactEvents()[0].fromExtension).toBe(false);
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
