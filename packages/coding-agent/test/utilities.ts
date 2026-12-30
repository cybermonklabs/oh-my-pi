/**
 * Shared test utilities for coding-agent tests.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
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

/**
 * The Claude model the E2E files call (`E2E=1` with `ANTHROPIC_API_KEY`). Claude Sonnet 4.5, which they called
 * before, is retired: on 2026-12-28 Anthropic answered `not_found_error` "model: claude-sonnet-4-5" (and
 * `claude-sonnet-4-5-20250929`) through every Anthropic account of the company model gateway, while Claude Sonnet
 * 4.6 answered.
 *
 * `PI_TEST_ANTHROPIC_BASE_URL` sends the calls to another Anthropic Messages endpoint, such as a model gateway.
 * The test preload removes `ANTHROPIC_BASE_URL` from every test process (scripts/test-env.ts), and keeps
 * `PI_TEST_*` names.
 */
export function e2eAnthropicModel(): Model<"anthropic-messages"> {
	const model = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-6");
	if (!model) throw new Error("the bundled catalog has no anthropic/claude-sonnet-4-6");
	const baseUrl = Bun.env.PI_TEST_ANTHROPIC_BASE_URL;
	return baseUrl ? { ...model, baseUrl } : model;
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
	/** The job manager the session's background jobs run in */
	asyncJobManager?: AsyncJobManagerApi;
	/** The model the session's agent calls (default: the bundled anthropic/claude-sonnet-4-5) */
	model?: Model;
	/** The provider call of the session's side requests (branch summaries, compaction), e.g. a stand-in provider */
	sideStreamFn?: StreamFn;
}

/**
 * Resources returned by createTestSession that need cleanup.
 */
export interface TestSessionContext {
	session: AgentSession;
	sessionManager: SessionManager;
	tempDir: string;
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
 * Create an AgentSession for testing with proper setup and cleanup.
 * Use this for e2e tests that need real LLM calls.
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

	const model = options.model ?? getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const agent = new Agent({
		getApiKey: () => e2eApiKey("ANTHROPIC_API_KEY"),
		initialState: {
			model,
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

	const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		extensionRunner: options.extensionRunner,
		obfuscator: options.obfuscator,
		asyncJobManager: options.asyncJobManager,
		sideStreamFn: options.sideStreamFn,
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

	return { session, sessionManager, tempDir, cleanup };
}
