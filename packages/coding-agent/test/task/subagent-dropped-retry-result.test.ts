/**
 * A subagent whose provider fails a request with a 503 retries it (`retry.maxRetries` 1). Compaction owns the
 * subagent's session when the backoff ends (the session's own `isCompacting` reads true, as during a handoff), so the
 * retry's continuation is dropped as `session-unavailable` and no retry is sent. The run must end on that failure: the
 * executor reports exit 1 with the provider's error. It must not hang, and it must not report the reply before the
 * failure (an earlier text with a tool call) as its result with exit 0.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, logger, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const AGENT_ID = "DroppedRetry";
const MOCK_API_SOURCE = "test/subagent-dropped-retry-result";
const EARLIER = "EARLIER_REPLY_TEXT: notes written before the failure.";
const PROVIDER_ERROR = "503 service unavailable: overloaded_error";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
let savedEnv: Record<string, string | undefined> = {};
let root: string;

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(() => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-dropped-retry-"));
	const home = path.join(root, "home");
	fs.mkdirSync(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

it("a subagent whose retry continuation compaction dropped ends exit 1 on the provider failure", async () => {
	const cwd = path.join(root, "home", "work");
	fs.mkdirSync(cwd, { recursive: true });
	fs.writeFileSync(path.join(cwd, "notes.txt"), "notes\n");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);

	// The subagent's session, taken when the executor prompts it.
	let session: AgentSession | undefined;
	const realPrompt = AgentSession.prototype.prompt;
	vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(function (this: AgentSession, ...args) {
		session ??= this;
		return realPrompt.apply(this, args as Parameters<typeof realPrompt>);
	});
	// Compaction owns the session from the retry's start until its continuation is skipped.
	let skipReason: unknown;
	const skipped = Promise.withResolvers<void>();
	const realDebug = logger.debug.bind(logger);
	vi.spyOn(logger, "debug").mockImplementation(((message: string, context?: Record<string, unknown>) => {
		if (message === "agent.continue skipped after scheduling" && context?.source === "automatic-retry") {
			skipReason ??= context.reason;
			if (session) Reflect.deleteProperty(session, "isCompacting");
			skipped.resolve();
		}
		return realDebug(message, context);
	}) as typeof logger.debug);

	let requests = 0;
	const mock = createMockModel({
		handler: context => {
			// Side requests (a title) carry no tools; the subagent's own requests carry `read`. An unstructured run has no
			// `yield`: its result is its final message.
			if (!(context.tools ?? []).some(tool => tool.name === "read")) return { content: ["label"] };
			requests++;
			if (requests === 1) {
				// The reply before the failure: text and a tool call.
				return {
					content: [EARLIER, { type: "toolCall", name: "read", arguments: { path: "notes.txt" } }],
				};
			}
			if (requests === 2) {
				const owner = session;
				if (!owner) throw new Error("expected the subagent's session");
				const unsubscribe = owner.subscribe(event => {
					if (event.type !== "auto_retry_start") return;
					unsubscribe();
					// The backoff (500-900 ms) ends while compaction holds the session.
					Object.defineProperty(owner, "isCompacting", { configurable: true, get: () => true });
				});
				return { throw: PROVIDER_ERROR };
			}
			return { content: ["LATE_FINAL_TEXT: a reply after the failure."] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);

	const abort = new AbortController();
	const started = Date.now();
	const run = runSubprocess({
		cwd,
		artifactsDir: path.join(root, "artifacts"),
		agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
		task: "read notes.txt and report",
		index: 0,
		id: AGENT_ID,
		modelOverride: "mock/mock-model",
		authStorage,
		modelRegistry,
		signal: abort.signal,
		settings: Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"compaction.keepRecentTokens": 1,
			"retry.enabled": true,
			"retry.baseDelayMs": 500,
			"retry.maxDelayMs": 900,
			"retry.maxRetries": 1,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		}),
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
	});
	try {
		// The run reaches the retry's skip, or ends without one (which the skip reason below then fails).
		await Promise.race([skipped.promise, run]);
		const settled = await Promise.race([run.then(result => ({ result })), Bun.sleep(10_000).then(() => undefined)]);
		let outcome: Record<string, unknown>;
		if (settled) {
			outcome = {
				settled: true,
				exitCode: settled.result.exitCode,
				stderrHasProviderError: (settled.result.stderr ?? "").includes("503"),
				requests,
			};
		} else {
			// The run did not end by itself: stop it and record how it ends.
			const requestsAtTimeout = requests;
			abort.abort(new Error("stopped by the test after 10 s"));
			const ended = await Promise.race([run.then(result => result), Bun.sleep(10_000).then(() => undefined)]);
			outcome = {
				settled: false,
				requests: requestsAtTimeout,
				afterAbort: ended
					? { exitCode: ended.exitCode, aborted: ended.aborted, stderr: (ended.stderr ?? "").slice(0, 160) }
					: "did not end within 10 s of the abort",
			};
		}
		console.log(
			"OUTCOME",
			JSON.stringify({
				...outcome,
				skipReason,
				stderr: settled ? (settled.result.stderr ?? "").slice(0, 240) : undefined,
				elapsedMs: Date.now() - started,
			}),
		);
		expect(skipReason).toBe("session-unavailable");
		expect(outcome).toEqual({
			settled: true,
			exitCode: 1,
			stderrHasProviderError: true,
			requests: 2,
		});
	} finally {
		abort.abort();
		await Promise.race([run.catch(() => undefined), Bun.sleep(5_000)]);
		authStorage.close();
	}
}, 60_000);
