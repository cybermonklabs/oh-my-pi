/**
 * Shared test utilities for coding-agent tests.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { e2eApiKey } from "../../ai/test/oauth";

export { e2eApiKey };

const SCRIPTED_SESSION_MODEL_ID = "claude-sonnet-4-5";

/**
 * The model the session end-to-end tests run on: a catalog Anthropic model, so routing, keys, compaction methods and
 * branch summaries take the paths a real session takes. Its requests go to a scripted backend
 * ({@link createScriptedBackend}), never the network. Looked up on use, so a file that imports these utilities without
 * it does not fail when the catalog drops it; a test that uses it fails naming the model.
 */
export function scriptedSessionModel(): Model {
	const model = getBundledModel("anthropic", SCRIPTED_SESSION_MODEL_ID);
	if (!model) throw new Error(`The bundled catalog has no anthropic/${SCRIPTED_SESSION_MODEL_ID}`);
	return model;
}

/** The key every scripted session uses; nothing checks it, but key resolution must find one. */
export const SCRIPTED_CREDENTIAL = "scripted-test-key";

/** Every text a request's messages carry, oldest first, one string per message. */
export function requestTexts(context: Context): string[] {
	return context.messages.map(message =>
		typeof message.content === "string"
			? message.content
			: message.content.map(block => ("text" in block ? block.text : "")).join(""),
	);
}

/**
 * The scripted model backend of the session end-to-end tests: pi-ai's mock provider, given to the agent as its stream
 * function and to the session as its side-request stream function, so turns, compaction summaries and branch summaries
 * are answered from `reply` and recorded in `calls`. Unless `reply` is given, the `n`th request is answered
 * `scripted reply <n>` with 100 input and 10 output tokens of usage, so compaction has a context size to read.
 */
export function createScriptedBackend(reply?: MockHandler): MockModel {
	let answered = 0;
	return createMockModel({
		handler: reply ?? (() => ({ content: [`scripted reply ${++answered}`], usage: { input: 100, output: 10 } })),
	});
}

/**
 * Options for creating a test session.
 */
export interface TestSessionOptions {
	/** Use in-memory session (no file persistence) */
	inMemory?: boolean;
	/** The session manager to drive (one on a store a test controls); `inMemory` is then ignored */
	sessionManager?: SessionManager;
	/** Custom system prompt */
	systemPrompt?: string | string[];
	/** Custom settings overrides */
	settingsOverrides?: Record<string, unknown>;
	/** Extension runner to wire into the session (e.g. to stub `session_before_tree`/etc. hooks) */
	extensionRunner?: ExtensionRunner;
	/** Secret obfuscator to wire into the session (e.g. to test deobfuscation of persisted tool arguments) */
	obfuscator?: SecretObfuscator;
	/** How the scripted backend answers each request (see {@link createScriptedBackend}) */
	reply?: MockHandler;
	/** The job manager the session's background jobs run in */
	asyncJobManager?: AsyncJobManagerApi;
}

/**
 * Resources returned by createTestSession that need cleanup.
 */
export interface TestSessionContext {
	session: AgentSession;
	sessionManager: SessionManager;
	tempDir: string;
	/** The scripted model backend every request of the session goes to, with each call it received */
	backend: MockModel;
	cleanup: () => Promise<void>;
}

/**
 * Create a minimal user message for testing.
 */
export function userMsg(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

/**
 * Create a minimal assistant message for testing.
 */
export function assistantMsg(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

/**
 * Create an AgentSession for testing with proper setup and cleanup. Its model requests, turns and side requests alike,
 * go to a scripted backend ({@link createScriptedBackend}): no key, no network.
 */
export async function createTestSession(options: TestSessionOptions = {}): Promise<TestSessionContext> {
	const tempDir = path.join(os.tmpdir(), `omp-test-${Snowflake.next()}`);
	// Interactive editor input must not contact the developer's global text-predict daemon.
	const settingsOverrides = { "spelling.autocomplete": "off", ...options.settingsOverrides };
	fs.mkdirSync(tempDir, { recursive: true });

	const toolSession: ToolSession = {
		cwd: tempDir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(settingsOverrides),
	};
	const tools = await createTools(toolSession);

	const backend = createScriptedBackend(options.reply);
	const agent = new Agent({
		getApiKey: () => SCRIPTED_CREDENTIAL,
		streamFn: backend.stream,
		initialState: {
			model: scriptedSessionModel(),
			systemPrompt: Array.isArray(options.systemPrompt)
				? options.systemPrompt
				: [options.systemPrompt ?? "You are a helpful assistant. Be extremely concise."],
			tools,
		},
	});

	const sessionManager =
		options.sessionManager ??
		(options.inMemory
			? SessionManager.inMemory()
			: SessionManager.create(tempDir, SessionManager.getDefaultSessionDir(tempDir, path.join(tempDir, "agent"))));
	const settings = Settings.isolated(settingsOverrides);

	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", SCRIPTED_CREDENTIAL);
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { cacheDbPath: ":memory:" });
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		extensionRunner: options.extensionRunner,
		obfuscator: options.obfuscator,
		sideStreamFn: backend.stream,
		asyncJobManager: options.asyncJobManager,
	});

	// Must subscribe to enable session persistence
	session.subscribe(() => {});

	const cleanup = async () => {
		await session.dispose();
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true });
		}
	};

	return { session, sessionManager, tempDir, backend, cleanup };
}
