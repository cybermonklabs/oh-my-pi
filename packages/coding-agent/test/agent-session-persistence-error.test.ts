import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, RETRY_REPLACED_TURN_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

class FailingRewriteStorage extends MemorySessionStorage {
	failNextRewrite = false;

	override async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (this.failNextRewrite) {
			this.failNextRewrite = false;
			throw new Error("ENOSPC: synthetic session rewrite failure");
		}
		await super.writeTextAtomic(path, content, options);
	}
}

class FailingAppendStorage extends MemorySessionStorage {
	failNextAppend = false;

	override appendSync(path: string, chunk: string): void {
		if (this.failNextAppend) {
			this.failNextAppend = false;
			throw new Error("ENOSPC: synthetic session append failure");
		}
		super.appendSync(path, chunk);
	}
}

beforeAll(async () => {
	await initTheme(false);
});

function clearCommandRuntime(session: AgentSession): { ctx: InteractiveModeContext } {
	const ctx = {
		session,
		sessionManager: session.sessionManager,
		editor: { setText: () => {} },
		statusLine: { invalidate: () => {} },
		clearTransientSessionUi: () => {},
		resetTranscript: () => {},
		updateEditorBorderColor: () => {},
		present: () => {},
		ui: { requestRender: () => {} },
	} as unknown as InteractiveModeContext;
	const controller = new CommandController(ctx);
	ctx.handleResetContextCommand = () => controller.handleResetContextCommand();
	return { ctx };
}

describe("AgentSession persistence failure context", () => {
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	afterEach(async () => {
		await session?.dispose();
		authStorage?.close();
		authStorage = undefined;
		session = undefined;
	});

	it("does not deliver a queued persistence warning after atomic recovery restores durability", async () => {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses: [{ content: ["acknowledged"] }] });
		const storage = new FailingRewriteStorage();
		const sessionManager = SessionManager.create("/cwd", "/sessions", storage);
		await sessionManager.ensureOnDisk();
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});

		await sessionManager.appendEntriesAtomically(() => sessionManager.appendCustomEntry("durable-before-rewrite"));
		storage.failNextRewrite = true;
		await expect(
			sessionManager.appendEntriesAtomically(() => sessionManager.appendCustomEntry("rejected-rewrite")),
		).rejects.toThrow("synthetic session rewrite failure");
		expect(sessionManager.getPersistenceFailure()).toBeUndefined();

		await session.prompt("continue the task");

		expect(
			session.agent.state.messages.some(
				message => message.role === "custom" && message.customType === "session-persistence-error",
			),
		).toBe(false);
		expect(JSON.stringify(mock.calls[0]?.context.messages)).not.toContain("session-persistence-error");
	});

	it("does not deliver a queued persistence warning after a later append in the turn recovers", async () => {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses: [{ content: ["acknowledged"] }] });
		const storage = new FailingAppendStorage();
		const sessionManager = SessionManager.create("/cwd", "/sessions", storage);
		await sessionManager.ensureOnDisk();
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});

		storage.failNextAppend = true;
		sessionManager.appendCustomEntry("failed-entry");
		expect(sessionManager.getPersistenceFailure()).toBeDefined();
		sessionManager.appendCustomEntry("recovered-entry");
		expect(sessionManager.getPersistenceFailure()).toBeUndefined();

		await session.prompt("continue the task");

		expect(mock.calls).toHaveLength(1);
		expect(
			session.agent.state.messages.some(
				message => message.role === "custom" && message.customType === "session-persistence-error",
			),
		).toBe(false);
		expect(JSON.stringify(mock.calls[0]?.context.messages)).not.toContain("session-persistence-error");
	});

	it("delivers the persistence warning after a real /clear while the failure remains latched", async () => {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses: [{ content: ["acknowledged"] }] });
		const storage = new FailingRewriteStorage();
		const sessionManager = SessionManager.create("/cwd", "/sessions", storage);
		await sessionManager.ensureOnDisk();
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});

		const durableEntryId = sessionManager.appendCustomEntry("durable-before-rewrite");
		const durableEntry = sessionManager.getEntry(durableEntryId);
		if (!durableEntry || durableEntry.type !== "custom") throw new Error("Expected durable custom entry");
		durableEntry.data = { rewritten: true };
		storage.failNextRewrite = true;
		await expect(sessionManager.rewriteEntries()).rejects.toThrow("synthetic session rewrite failure");
		expect(sessionManager.getPersistenceFailure()).toBeDefined();

		expect(await executeBuiltinSlashCommand("/clear", clearCommandRuntime(session))).toBe(true);
		await session.prompt("continue the task");

		const warning = session.agent.state.messages.find(
			message => message.role === "custom" && message.customType === "session-persistence-error",
		);
		expect(warning).toMatchObject({ display: false, attribution: "agent" });
		if (warning?.role !== "custom" || typeof warning.content !== "string") {
			throw new Error("Expected the persistence warning to be a hidden custom message");
		}
		const providerContext = JSON.stringify(mock.calls[0]?.context.messages);
		expect(providerContext.split(warning.content).length - 1).toBe(1);
		await sessionManager.recoverPersistenceFromCurrentState();
	});

	it("delivers one warning after /clear when its reset boundary is the first persistence failure", async () => {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses: [{ content: ["acknowledged"] }] });
		const storage = new FailingAppendStorage();
		const sessionManager = SessionManager.create("/cwd", "/sessions", storage);
		await sessionManager.ensureOnDisk();
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		sessionManager.appendCustomEntry("durable-before-clear");

		storage.failNextAppend = true;
		expect(await executeBuiltinSlashCommand("/clear", clearCommandRuntime(session))).toBe(true);
		expect(sessionManager.getPersistenceFailure()).toBeDefined();
		await session.prompt("continue the task");

		const warnings = session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "session-persistence-error",
		);
		expect(warnings).toHaveLength(1);
		const warning = warnings[0];
		if (warning?.role !== "custom" || typeof warning.content !== "string") {
			throw new Error("Expected the persistence warning to be a hidden custom message");
		}
		const providerContext = JSON.stringify(mock.calls[0]?.context.messages);
		expect(providerContext.split(warning.content).length - 1).toBe(1);
	});

	it("does not warn after /clear when its reset boundary republishes the session", async () => {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses: [{ content: ["acknowledged"] }] });
		const storage = new FailingAppendStorage();
		const sessionManager = SessionManager.create("/cwd", "/sessions", storage);
		await sessionManager.ensureOnDisk();
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});

		storage.failNextAppend = true;
		sessionManager.appendCustomEntry("lost-append");
		expect(sessionManager.getPersistenceFailure()).toBeDefined();

		// The reset boundary's full rewrite succeeds and republishes the lost append.
		expect(await executeBuiltinSlashCommand("/clear", clearCommandRuntime(session))).toBe(true);
		expect(sessionManager.getPersistenceFailure()).toBeUndefined();
		await session.prompt("continue the task");

		expect(mock.calls).toHaveLength(1);
		expect(
			session.agent.state.messages.some(
				message => message.role === "custom" && message.customType === "session-persistence-error",
			),
		).toBe(false);
	});
});

describe("AgentSession message_end persistence history failures", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** The error notices of one prompt whose assistant message's write throws `kind`'s error. */
	async function promptWithFailedWrite(kind: "fence" | "revoked", emissionFails: boolean) {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses: [{ content: ["acknowledged"] }] });
		const sessionManager = SessionManager.inMemory("/cwd");
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const modelRegistry = new ModelRegistry(authStorage);
		const extensionRunner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			"/cwd",
			sessionManager,
			modelRegistry,
			undefined,
			settings,
		);
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({ agent, sessionManager, settings, modelRegistry, extensionRunner });
		const error =
			kind === "fence"
				? new SessionHistoryNotLoadedError("store the assistant message")
				: new HistoryGuardRevokedError("store the assistant message");
		const append = sessionManager.appendMessage.bind(sessionManager);
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role === "assistant") throw error;
			return append(message);
		});
		if (emissionFails) {
			vi.spyOn(extensionRunner, "hasHandlers").mockImplementation(type => type === "message_end");
			vi.spyOn(extensionRunner, "emit").mockImplementation(async event => {
				if (event.type === "message_end" && event.message.role === "assistant") throw new Error("emission failed");
				return undefined as never;
			});
		}
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "error") notices.push(event.message);
		});
		try {
			await session.prompt("continue the task").catch(() => {});
			await session.waitForIdle();
			return { error, notices };
		} finally {
			await session.dispose();
			authStorage.close();
		}
	}

	// If this regresses, agent-core's fire-and-forget event delivery only logs the session handler's rejection.
	it.each(["fence", "revoked"] as const)("reports a %s from the message's write at the event boundary", async kind => {
		const { error, notices } = await promptWithFailedWrite(kind, false);
		expect(notices).toEqual([`Handling the agent's message_end event failed: ${error.message}`]);
	});

	// If this regresses, a fence or an ended guard the message's write meets is only logged while the emission's
	// error is thrown.
	it.each(["fence", "revoked"] as const)(
		"reports a %s from the message's write beside a failed emission",
		async kind => {
			const { error, notices } = await promptWithFailedWrite(kind, true);
			expect(notices).toEqual([`Persisting a message failed: ${error.message}`]);
		},
	);
});

describe("AgentSession retry records meeting a history failure", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// If this regresses, the record of a turn the retry dropped from the live context fails with only a debug log.
	it.each(["fence", "revoked"] as const)("reports a %s from recording the turn a retry dropped", async kind => {
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [
				{
					// A visible text block would make the failed turn replay-unsafe, and the retry would not run.
					content: [{ type: "thinking", thinking: "Transient failure." }],
					stopReason: "error",
					errorMessage: "503 service unavailable: overloaded_error",
				},
				{ content: ["recovered"] },
			],
		});
		const sessionManager = SessionManager.inMemory("/cwd");
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.maxRetries": 2,
			"retry.baseDelayMs": 1,
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
		});
		const error =
			kind === "fence"
				? new SessionHistoryNotLoadedError("record a retried turn")
				: new HistoryGuardRevokedError("record a retried turn");
		const append = sessionManager.appendCustomEntry.bind(sessionManager);
		vi.spyOn(sessionManager, "appendCustomEntry").mockImplementation((customType, data) => {
			if (customType === RETRY_REPLACED_TURN_ENTRY_TYPE) throw error;
			return append(customType, data);
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "error") notices.push(event.message);
		});
		try {
			await session.prompt("continue the task");
			await session.waitForIdle();

			expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(notices).toEqual([`Recording a dropped turn failed: ${error.message}`]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});
});
