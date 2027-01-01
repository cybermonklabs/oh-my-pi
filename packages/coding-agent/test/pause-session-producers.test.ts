/**
 * Each request the coding agent sends for itself, outside an agent loop: `/pause` holds it until the resume, before
 * its own time budget starts, and a request whose owner goes away while it is held is never sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { ChoiceQuestion, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import * as connectionPrewarm from "@oh-my-pi/pi-ai/providers/connection-prewarm";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { generateChangelogEntries } from "@oh-my-pi/pi-coding-agent/commit/changelog/generate";
import { OmpCommitInference } from "@oh-my-pi/pi-coding-agent/commit/conventional/inference";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { attemptEditAutoRepair } from "@oh-my-pi/pi-coding-agent/edit/auto-repair";
import { runMagicEdit } from "@oh-my-pi/pi-coding-agent/edit/magic";
import { getCompletionHandle, runEvalCompletion } from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import { generateTextReviewContextSummary } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/text-summary";
import { createSkillDescriptionCompressor } from "@oh-my-pi/pi-coding-agent/extensibility/skill-descriptions";
import { createModelJobWidgetAuthor } from "@oh-my-pi/pi-coding-agent/job-widgets/author";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { startMemoryStartupTask } from "@oh-my-pi/pi-coding-agent/memories";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { extractYieldAskForm } from "@oh-my-pi/pi-coding-agent/session/yield-to-ask";
import { runSharpshooterConsolidation } from "@oh-my-pi/pi-coding-agent/sharpshooter/consolidate";
import {
	flushSharpshooterExtraction,
	maybeStartSharpshooterExtraction,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/extract";
import { appendSharpshooterDelta } from "@oh-my-pi/pi-coding-agent/sharpshooter/queue";
import { requestStepSummary } from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { SpeechEnhancer } from "@oh-my-pi/pi-coding-agent/tts/speech-enhancer";
import { generateCommitMessage } from "@oh-my-pi/pi-coding-agent/utils/commit-message-generator";
import { askImageQuestion } from "@oh-my-pi/pi-coding-agent/utils/image-question";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import {
	acrossPause,
	answerRequests,
	HELD_MODEL,
	HELD_MODEL_REF,
	heldModelRegistry,
	observeGateWait,
} from "./helpers/pause-gate";

let dir: TempDir;
const sessions: AgentSession[] = [];

beforeEach(() => {
	dir = TempDir.createSync("@pause-session-producers-");
});

afterEach(async () => {
	// The gate is process-global: never leave it engaged for later tests.
	agentPauseGate.resume();
	for (const session of sessions.splice(0)) await session.dispose();
	vi.restoreAllMocks();
	ai.clearCustomApis();
	await dir.remove();
});

const heldSettings = (overrides: Record<string, unknown> = {}): Settings =>
	Settings.isolated({
		modelRoles: { smol: HELD_MODEL_REF, tiny: HELD_MODEL_REF, widget: HELD_MODEL_REF, default: HELD_MODEL_REF },
		"retry.fallbackChains": { smol: [], tiny: [], widget: [] },
		...overrides,
	});

/** What a tool reads of its session. */
function toolSession(overrides: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: dir.path(),
		settings: heldSettings(overrides),
		modelRegistry: heldModelRegistry(),
		sessionManager: SessionManager.inMemory(dir.path()),
		getSessionId: () => "held-session",
		getActiveModelString: () => HELD_MODEL_REF,
	} as unknown as ToolSession;
}

/** An edit that broke a file's parse, repaired by asking a model. */
async function repairEdit(signal?: AbortSignal): Promise<unknown> {
	const filePath = dir.join("edited.ts");
	const prev = "function f() {\n\treturn compute(1);\n}\n";
	const next = "function f() {\n\treturn computeNext(1;\n}\n";
	await Bun.write(filePath, next);
	return attemptEditAutoRepair({
		session: toolSession({ "edit.autoRepair.enabled": true }),
		snapshot: { path: filePath, prev, next },
		writethrough: async () => undefined,
		signal,
	} as never);
}

/** An edit described in prose, applied by a model. */
async function describedEdit(signal?: AbortSignal): Promise<unknown> {
	await Bun.write(dir.join("sample.ts"), "export const value = 1;\n");
	return runMagicEdit({
		session: toolSession(),
		input: "# sample.ts\nSet value to 2.",
		apply: async () => ({ content: [] }),
		signal,
	});
}

/** An eval cell's `completion()`, awaited to its end. */
async function evalCompletion(signal?: AbortSignal): Promise<unknown> {
	const { id } = await runEvalCompletion({ prompt: "q", model: "smol" }, { session: toolSession(), signal });
	return getCompletionHandle(id)?.promise;
}

const DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";

interface Producer {
	name: string;
	/** What the model answers. */
	answer?: string;
	/** Sends the request; `signal` is its owner's, where the request takes one. */
	start(signal?: AbortSignal): Promise<unknown>;
	/** The request runs under a time budget of its own. */
	budget?: true;
	/** The request takes no signal from its caller. */
	noSignal?: true;
}

const PRODUCERS: Producer[] = [
	{
		name: "a skill description",
		answer: "Short hint.",
		start: () =>
			createSkillDescriptionCompressor(heldModelRegistry(), heldSettings()).compress(
				"skill",
				"Long text",
				"Shorten",
			),
		budget: true,
		noSignal: true,
	},
	{
		name: "a sharpshooter consolidation",
		start: async () => {
			const cwd = dir.join("project");
			await appendSharpshooterDelta(dir.path(), cwd, {
				v: 1,
				kind: "architecture_decision",
				statement: "Keep boundaries explicit.",
				source: "explicit_user",
				evidence: "Keep boundaries explicit.",
				friction: { corrective: false, regression: false, subtle: true },
				sessionId: "held-session",
				ts: 1,
			});
			return runSharpshooterConsolidation({
				agentDir: dir.path(),
				cwd,
				settings: heldSettings(),
				modelRegistry: heldModelRegistry(),
				sessionId: "held-session",
				force: true,
			});
		},
		noSignal: true,
	},
	{
		name: "a job widget",
		answer: "{}",
		start: (signal = new AbortController().signal) =>
			createModelJobWidgetAuthor({
				settings: heldSettings(),
				modelRegistry: heldModelRegistry(),
				sessionId: () => "held-session",
			})({ brief: { command: "make" }, sources: [] } as never, signal),
	},
	{
		name: "a step summary",
		answer: "Ran the tests",
		start: () =>
			requestStepSummary(
				{
					settings: heldSettings(),
					modelRegistry: heldModelRegistry(),
					sessionId: "held-session",
					agent: {},
					model: HELD_MODEL,
					prepareSimpleStreamOptions: (options: unknown) => options,
				} as unknown as AgentSession,
				"bash: make test",
				undefined,
			),
		budget: true,
		noSignal: true,
	},
	{
		name: "a question form read from a reply",
		start: signal =>
			extractYieldAskForm(
				{ userRequest: "Fix it", assistantReply: "Shall I also update the docs?" },
				{ settings: heldSettings(), registry: heldModelRegistry(), signal },
			),
	},
	{ name: "an edit auto-repair", answer: "\treturn computeNext(1);", start: repairEdit, budget: true },
	{ name: "a described edit", answer: "DONE", start: describedEdit, budget: true },
	{ name: "an eval completion", start: evalCompletion },
	{
		name: "an image question",
		start: signal =>
			askImageQuestion(
				toolSession({ "images.questionTimeoutMs": 5_000 }),
				{ model: HELD_MODEL, selectedPattern: undefined },
				{ resolvedPath: "a.png", mimeType: "image/png", data: "aGk=", textNote: "", bytes: 2 },
				"What is this?",
				signal,
			),
		budget: true,
	},
	{
		name: "a speech rewrite",
		start: signal =>
			new SpeechEnhancer({
				settings: heldSettings(),
				registry: heldModelRegistry(),
				sessionId: "held-session",
			}).rewrite("**Done.**", signal),
		budget: true,
	},
	{
		name: "an isolated task's commit message",
		answer: "fix: keep the boundary",
		start: () => generateCommitMessage(DIFF, heldModelRegistry(), heldSettings()),
		noSignal: true,
	},
	{
		name: "a changelog entry",
		answer: '{"entries":{"Fixed":["Keeps the boundary."]}}',
		start: () =>
			generateChangelogEntries({
				model: HELD_MODEL,
				apiKey: "test-key",
				sessionId: "held-session",
				changelogPath: "CHANGELOG.md",
				isPackageChangelog: false,
				stat: "1 file changed",
				diff: DIFF,
			}),
		noSignal: true,
	},
	{
		name: "a commit's analysis",
		start: signal => {
			const target = { model: HELD_MODEL, apiKey: "test-key" };
			return new OmpCommitInference({
				primary: target,
				smol: target,
				config: { maxRetries: 1, initialBackoffMs: 0 },
				cache: null,
				signal,
			} as never).complete(
				{
					role: "analysis",
					promptFamily: "analysis",
					toolName: "analysis",
					operation: "analysis",
					progressLabel: "Analyzing",
					systemPrompt: "",
					userPrompt: DIFF,
				} as never,
				response => response.text,
			);
		},
		budget: true,
	},
	{
		name: "an /annotate summary",
		start: signal =>
			generateTextReviewContextSummary(
				{
					model: HELD_MODEL,
					modelRegistry: heldModelRegistry(),
					sessionManager: SessionManager.inMemory(dir.path()),
				},
				"The text to annotate.",
				signal,
			),
		budget: true,
	},
];

describe("/pause holds each request sent outside an agent loop", () => {
	it.each(PRODUCERS.map(producer => [producer.name, producer] as const))(
		"%s waits for the resume, its time budget with it",
		async (_name, { answer = "An answer.", start }) => {
			const counts = await acrossPause(answerRequests(answer), start);
			expect(counts).toMatchObject({ paused: 0, budgets: 0 });
			expect(counts.resumed).toBeGreaterThan(0);
		},
	);

	it.each(PRODUCERS.filter(producer => !producer.noSignal).map(producer => [producer.name, producer] as const))(
		"%s is never sent when its owner cancels it while it is held",
		async (_name, { answer = "An answer.", start }) => {
			const sent = answerRequests(answer);
			const owner = new AbortController();
			const wait = observeGateWait();
			try {
				agentPauseGate.pause();
				const run = start(owner.signal).then(
					() => undefined,
					() => undefined,
				);
				await Promise.race([wait.parked, run]);
				expect(sent).toEqual([]);
				owner.abort(new Error("owner went away"));
				// The wait ends with the owner, not with the resume.
				await run;
				agentPauseGate.resume();
				expect(sent).toEqual([]);
			} finally {
				wait.restore();
			}
		},
	);
});

describe("/pause and a request that a pause reaches in its own preparation", () => {
	// The hold before the budget has passed by then: the request carries another one to the provider layer.
	it.each(PRODUCERS.map(producer => [producer.name, producer] as const))(
		"%s still waits for the resume",
		async (_name, { answer = "An answer.", start }) => {
			const sent = answerRequests(answer);
			const wait = observeGateWait();
			const complete = ai.completeSimple;
			const pausing = vi.spyOn(ai, "completeSimple").mockImplementation((model, context, options) => {
				agentPauseGate.pause();
				return complete(model, context, options);
			});
			try {
				const run = start().then(
					() => undefined,
					() => undefined,
				);
				await Promise.race([wait.parked, run]);
				expect(sent).toEqual([]);
				pausing.mockRestore();
				agentPauseGate.resume();
				await run;
				expect(sent.length).toBeGreaterThan(0);
				expect(sent).not.toContain(true);
			} finally {
				wait.restore();
			}
		},
	);
});

describe("a sharpshooter extraction under /pause", () => {
	const host = (overrides: Record<string, unknown> = {}) => {
		const closing = new AbortController();
		const session = {
			isDisposed: false,
			messages: [{ role: "user", content: "Preserve this product behavior across releases.", timestamp: 1 }],
			sessionId: "held-session",
			sessionManager: { getCwd: () => dir.path() },
			disposalSignal: closing.signal,
			...overrides,
		} as unknown as AgentSession;
		return {
			session,
			dispose: () => {
				Reflect.set(session, "isDisposed", true);
				closing.abort(new Error("Session disposed"));
			},
		};
	};
	const extract = (session: AgentSession) => {
		maybeStartSharpshooterExtraction({
			session,
			settings: heldSettings(),
			modelRegistry: heldModelRegistry(),
			agentDir: dir.path(),
		});
		return flushSharpshooterExtraction(session, 60_000);
	};

	it("waits for the resume", async () => {
		const counts = await acrossPause(answerRequests("Nothing to record."), () => extract(host().session));
		expect(counts).toMatchObject({ paused: 0, resumed: 1 });
	});

	it("ends unsent when the session closes, so the close does not wait for the resume", async () => {
		const sent = answerRequests("Nothing to record.");
		const { session, dispose } = host();
		const wait = observeGateWait();
		try {
			agentPauseGate.pause();
			const flushed = extract(session);
			await Promise.race([wait.parked, flushed]);
			dispose();
			await flushed;
			agentPauseGate.resume();
			expect(sent).toEqual([]);
		} finally {
			wait.restore();
		}
	});

	// `omp -p` disposes its session right after the turn that started the extraction, and waits for it.
	it("still goes out from a closing session when nothing is paused", async () => {
		const sent = answerRequests("Nothing to record.");
		const { session, dispose } = host();
		const registry = heldModelRegistry();
		maybeStartSharpshooterExtraction({
			session,
			settings: heldSettings(),
			modelRegistry: Object.assign(registry, {
				resolver: () => async () => {
					dispose();
					return "test-key";
				},
			}),
			agentDir: dir.path(),
		});
		await flushSharpshooterExtraction(session, 60_000);
		expect(sent).toEqual([false]);
	});
});

// Memory startup extracts each old rollout and consolidates the results beside the agent loop.
describe("memory extraction and consolidation under /pause", () => {
	const stageOne = JSON.stringify({
		rollout_summary: "Rollout summary A",
		rollout_slug: "thread-a-rollout",
		raw_memory: "Raw memory A",
	});

	async function startup(signal: AbortSignal): Promise<{ settled: Promise<void> }> {
		const agentDir = dir.path();
		const sessionDir = path.join(agentDir, "sessions");
		const sessionFile = path.join(sessionDir, "current-session.jsonl");
		const rows = [
			{ type: "session", id: "thread-a", cwd: agentDir },
			{ type: "message", message: { role: "user", content: "summarize this rollout" } },
		];
		await Bun.write(sessionFile, `${JSON.stringify({ type: "session", id: "current-thread", cwd: agentDir })}\n`);
		await Bun.write(path.join(sessionDir, "thread-a.jsonl"), `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
		const settings = heldSettings({
			"memories.enabled": true,
			"memory.backend": "local",
			"memories.minRolloutIdleHours": 0,
			"memories.maxRolloutsPerStartup": 16,
			"memories.threadScanLimit": 64,
			"memories.phase2HeartbeatSeconds": 1,
		});
		const modelRegistry = heldModelRegistry();
		const settled = Promise.withResolvers<void>();
		startMemoryStartupTask({
			session: {
				sessionManager: {
					getSessionFile: () => sessionFile,
					getSessionDir: () => sessionDir,
					getSessionId: () => "current-thread",
					getCwd: () => agentDir,
					getStorage: () => new FileSessionStorage(),
				},
				sessionId: "current-thread",
				settings,
				model: HELD_MODEL,
				modelRegistry,
				beginLocalMemoryStartup: () => signal,
				endLocalMemoryStartup: () => settled.resolve(),
			} as never,
			settings,
			modelRegistry,
			agentDir,
			taskDepth: 0,
		});
		return { settled: settled.promise };
	}

	it("waits for the resume", async () => {
		const counts = await acrossPause(answerRequests(stageOne), async () => {
			await (
				await startup(new AbortController().signal)
			).settled;
		});
		expect(counts.paused).toBe(0);
		expect(counts.resumed).toBeGreaterThan(0);
	});

	it("ends unsent when the session closes", async () => {
		const sent = answerRequests(stageOne);
		const closing = new AbortController();
		const wait = observeGateWait();
		try {
			agentPauseGate.pause();
			const { settled } = await startup(closing.signal);
			await Promise.race([wait.parked, settled]);
			closing.abort();
			await settled;
			agentPauseGate.resume();
			expect(sent).toEqual([]);
		} finally {
			wait.restore();
		}
	});
});

describe("a /compact smolscan under /pause", () => {
	it("waits for the resume", async () => {
		const sent = answerRequests("No marks.");
		const sessionManager = SessionManager.inMemory(dir.path());
		const usage = { ...createAssistantMessage("").usage, input: 1_000, output: 100, totalTokens: 1_100 };
		for (const turn of ["first", "second", "third"]) {
			sessionManager.appendMessage({ role: "user", content: `${turn} turn`, timestamp: Date.now() });
			sessionManager.appendMessage({ ...createAssistantMessage(`${turn} answer`), usage });
		}
		const modelRegistry = heldModelRegistry();
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			sessionManager,
			authStorage: modelRegistry.authStorage,
			modelRegistry,
			settings: heldSettings({
				"compaction.enabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["smolscan"],
			}),
			model: HELD_MODEL,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		sessions.push(session);
		const counts = await acrossPause(sent, () => session.compact());
		expect(counts.paused).toBe(0);
		expect(counts.resumed).toBeGreaterThan(0);
	});
});

const TIER_QUESTION: ChoiceQuestion<"low" | "high"> = {
	type: "choice",
	instructions: "Choose the reasoning tier.",
	criteria: { low: "simple", high: "complex" },
};

describe("a native judge under /pause", () => {
	it("asks its question after the resume", async () => {
		const judge = {
			id: "jev-preview",
			name: "JEV Preview",
			api: "typesafe",
			provider: "typesafe",
			baseUrl: "https://judge.example.test/",
			kind: "judge",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		} as unknown as Model;
		const registry = heldModelRegistry();
		registry.authStorage.keys.setRuntime("typesafe", "ts-key");
		vi.spyOn(registry, "getAvailable").mockReturnValue([judge]);
		const sent: boolean[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				sent.push(agentPauseGate.paused);
				return Response.json({
					model: "jev-1.13.0",
					answers: {
						level: { type: "choice", choice: "high", probabilities: { low: 0.1, high: 0.9 }, confidence: 0.8 },
					},
					usage: { input_tokens: 8, output_tokens: 2 },
				});
			}),
		);
		const counts = await acrossPause(sent, () =>
			new ChainJudge({
				settings: Settings.isolated({ modelRoles: { judge: "typesafe/jev-preview" } }),
				registry,
				purpose: "test",
			}).judge({ state: "redesign the scheduler", questions: { level: TIER_QUESTION } }),
		);
		expect(counts).toMatchObject({ paused: 0, resumed: 1 });
	});
});

// The interactive mode prewarms the model connection on startup, on a model change and while the user types.
describe("the connection prewarm under /pause", () => {
	it("is skipped by a paused session, and goes out from a resumed one", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const prewarm = vi.spyOn(connectionPrewarm, "prewarmModelConnection").mockResolvedValue(undefined);
		agentPauseGate.pause();
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			sessionManager: SessionManager.inMemory(dir.path()),
			authStorage,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		sessions.push(session);
		session.prewarmModelConnection();
		expect(prewarm).not.toHaveBeenCalled();

		agentPauseGate.resume();
		session.prewarmModelConnection();
		expect(prewarm).toHaveBeenCalledTimes(1);
	});
});
