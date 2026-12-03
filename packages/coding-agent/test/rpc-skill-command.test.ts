import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSkillPromptMessage, renderSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { dispatchRpcSkillPrompt, tryRunRpcSkillCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	type RpcPromptTicket,
	watchAndReportPromptResult,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { CostCapError, type CostCapRefusal, type CostGateApi } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { type CustomMessage, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { removeWithRetries, Snowflake, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const skillPromptBuilder = {
	buildUserSkillPrompt: buildSkillPromptMessage,
	renderUserSkillPrompt: renderSkillPromptMessage,
};

describe("tryRunRpcSkillCommand", () => {
	test("dispatches registered /skill commands as skill prompt messages", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		let message: Pick<CustomMessage, "attribution" | "content" | "customType" | "details" | "display"> | undefined;
		let options:
			| { streamingBehavior?: "steer" | "followUp" | "aside"; queueChipText?: string; origin?: "outside" | "inside" }
			| undefined;

		const handled = await tryRunRpcSkillCommand(
			{
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				async promptCustomMessage(nextMessage: typeof message, nextOptions?: typeof options) {
					message = nextMessage;
					options = nextOptions;
					return true;
				},
			},
			"/skill:reviewer focus on risks",
		);

		expect(handled).toEqual({ agentInvoked: true });
		expect(message?.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
		expect(message?.content).toContain("Review the supplied code carefully.");
		expect(message?.content).toContain(`[Skill directory: ${dir}]`);
		expect(message?.content).toContain("focus on risks");
		expect(message?.display).toBe(true);
		expect(message?.attribution).toBe("user");
		expect(options).toEqual({
			streamingBehavior: "steer",
			queueChipText: "/skill:reviewer focus on risks",
			origin: "outside",
		});

		await removeWithRetries(dir);
	});

	test("honors the RPC prompt streaming behavior for registered /skill commands", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		let options: { streamingBehavior?: "steer" | "followUp" | "aside"; origin?: "outside" | "inside" } | undefined;
		try {
			const handled = await tryRunRpcSkillCommand(
				{
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage(nextMessage, nextOptions) {
						expect(nextMessage.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
						options = nextOptions;
						return true;
					},
				},
				"/skill:reviewer wait for the current turn",
				"followUp",
			);

			expect(handled).toEqual({ agentInvoked: true });
			expect(options?.streamingBehavior).toBe("followUp");
			// An RPC client's `/skill:` command is input from outside the session: it ends a cyber-policy hold.
			expect(options?.origin).toBe("outside");
		} finally {
			await removeWithRetries(dir);
		}
	});

	test("preserves attached images in skill prompt messages", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		let message: Pick<CustomMessage, "attribution" | "content" | "customType" | "details" | "display"> | undefined;
		const image = { type: "image" as const, data: "fake-png", mimeType: "image/png" };

		try {
			const handled = await tryRunRpcSkillCommand(
				{
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage(nextMessage) {
						message = nextMessage;
						return true;
					},
				},
				"/skill:reviewer inspect screenshot",
				"steer",
				[image],
			);

			expect(handled).toEqual({ agentInvoked: true });
			expect(message?.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
			expect(Array.isArray(message?.content)).toBe(true);
			expect(message?.content).toEqual([
				{ type: "text", text: expect.stringContaining("Review the supplied code carefully.") },
				image,
			]);
		} finally {
			await removeWithRetries(dir);
		}
	});

	test("ignores unknown skill commands so normal prompt handling can continue", async () => {
		const handled = await tryRunRpcSkillCommand(
			{
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [],
				async promptCustomMessage() {
					throw new Error("should not dispatch unknown skills");
				},
			},
			"/skill:missing",
		);

		expect(handled).toBe(false);
	});

	test("does not steal builtin slash-command arguments that mention registered skills", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		let dispatched = false;
		try {
			const handled = await tryRunRpcSkillCommand(
				{
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage() {
						dispatched = true;
						return true;
					},
				},
				"/compact /skill:reviewer",
			);

			expect(handled).toBe(false);
			expect(dispatched).toBe(false);
		} finally {
			await removeWithRetries(dir);
		}
	});
});

async function settleUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await Bun.sleep(1);
	}
	if (!condition()) throw new Error("condition not met while settling");
}

/** Prompt-result plumbing for an idle session; frames land in `frames`. */
function promptResultsFor(id: string, frames: object[] = []) {
	const results = new RpcPromptResults(
		{ isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0, hasPendingAsyncWork: () => false },
		frame => frames.push(frame),
	);
	return { ticket: results.begin(id), results };
}

describe("dispatchRpcSkillPrompt", () => {
	test("answers the prompt command once admitted, before the skill dispatch completes", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		const dispatchGate = Promise.withResolvers<void>();
		let promptCustomMessageCalls = 0;
		let origin: string | undefined;
		const result = await dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-1"),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				async promptCustomMessage(_message, options) {
					promptCustomMessageCalls += 1;
					origin = options?.origin;
					options?.onPromptAdmitted?.();
					await dispatchGate.promise;
					return true;
				},
			},
			message: "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});

		// The answer waits for admission (onPromptAdmitted, above) but not for the
		// rest of the dispatch pipeline: with the gate still closed, awaiting the
		// pipeline (usage preflight, compaction, provider calls) would hang this
		// call forever — it returns once admitted regardless.
		expect(result).toEqual({ agentInvoked: true });

		dispatchGate.resolve();
		await settleUntil(() => promptCustomMessageCalls === 1);
		expect(promptCustomMessageCalls).toBe(1);
		// An RPC client's `/skill:` command is input from outside the session: it ends a cyber-policy hold.
		expect(origin).toBe("outside");

		await removeWithRetries(dir);
	});

	test("does not answer before admission, unlike the pre-fix immediate ack", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");

		const admissionGate = Promise.withResolvers<void>();
		const promptCustomMessageCalled = Promise.withResolvers<void>();
		let settled = false;
		const resultPromise = dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-1b"),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				async promptCustomMessage(_message, options) {
					promptCustomMessageCalled.resolve();
					await admissionGate.promise;
					options?.onPromptAdmitted?.();
					return true;
				},
			},
			message: "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});
		void resultPromise.then(() => {
			settled = true;
		});

		// Wait past the real SKILL.md read (I/O, not just a microtask) so the
		// dispatch pipeline has actually reached admission, then flush pending
		// microtasks: resultPromise is still blocked on admissionGate, which
		// only resolve() below can release.
		await promptCustomMessageCalled.promise;
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(settled).toBe(false);

		admissionGate.resolve();
		expect(await resultPromise).toEqual({ agentInvoked: true });

		await removeWithRetries(dir);
	});

	test("returns null for non-skill messages", async () => {
		const result = await dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-2"),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [],
				async promptCustomMessage() {
					return true;
				},
			},
			message: "just a normal prompt",
			streamingBehavior: undefined,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});
		expect(result).toBeNull();
	});

	test("a late dispatch failure surfaces through onError, not the answer", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");

		const errors: Error[] = [];
		await dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-3"),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				async promptCustomMessage() {
					throw new Error("dispatch pipeline exploded");
				},
			},
			message: "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: error => errors.push(error),
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});

		await settleUntil(() => errors.length === 1);
		expect(errors.map(error => error.message)).toEqual(["dispatch pipeline exploded"]);

		await removeWithRetries(dir);
	});

	test("rejects before answering when the skill file cannot be read", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const missingSkillPath = path.join(dir, "SKILL.md");

		let promptCustomMessageCalls = 0;
		await expect(
			dispatchRpcSkillPrompt({
				...promptResultsFor("cmd-4"),
				session: {
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: missingSkillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage() {
						promptCustomMessageCalls += 1;
						return true;
					},
				},
				message: "/skill:reviewer go",
				streamingBehavior: undefined,
				onError: () => {},
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			}),
		).rejects.toThrow();
		expect(promptCustomMessageCalls).toBe(0);

		await removeWithRetries(dir);
	});

	test("emits a non-invoked completion frame when the dispatch bails before the turn starts", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");

		const frames: object[] = [];
		const result = await dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-5", frames),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				// Simulates the abort-overtakes-preflight race: promptCustomMessage
				// bails before agent.prompt() runs, so no agent_end is ever emitted.
				async promptCustomMessage() {
					return false;
				},
			},
			message: "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});

		expect(result).toEqual({ agentInvoked: true });
		await settleUntil(() => frames.length === 1);
		expect(frames).toEqual([
			{ type: "prompt_result", id: "cmd-5", agentInvoked: false, status: "completed", sessionSettled: true },
		]);

		await removeWithRetries(dir);
	});

	test("forwards attached images to promptCustomMessage", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");

		let message: Pick<CustomMessage, "attribution" | "content" | "customType" | "details" | "display"> | undefined;
		const image = { type: "image" as const, data: "fake-png", mimeType: "image/png" };

		try {
			const result = await dispatchRpcSkillPrompt({
				...promptResultsFor("cmd-img"),
				session: {
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage(nextMessage, options) {
						message = nextMessage;
						options?.onPromptAdmitted?.();
						return true;
					},
				},
				message: "/skill:reviewer go",
				streamingBehavior: undefined,
				onError: () => {},
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
				images: [image],
			});

			expect(result).toEqual({ agentInvoked: true });
			expect(Array.isArray(message?.content)).toBe(true);
			expect(message?.content).toEqual([{ type: "text", text: expect.stringContaining("Body.") }, image]);
		} finally {
			await removeWithRetries(dir);
		}
	});
});

describe("dispatchRpcSkillPrompt over a live session", () => {
	const BODY = "Review the supplied code carefully.";
	const image = {
		type: "image" as const,
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQAAAABJRU5ErkJggg==",
		mimeType: "image/png",
	};

	let dir: string;
	let skillPath: string;
	/** Holds the session files of a row; created on first use and removed after the row. */
	let temp: TempDir | undefined;
	/** Teardown of every session and auth store a row created, run after the row in reverse order. */
	const cleanups: Array<() => unknown> = [];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, `---\nname: reviewer\ndescription: Review code\n---\n\n${BODY}\n`);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		await temp?.remove();
		temp = undefined;
		await removeWithRetries(dir);
	});

	/**
	 * A persisted session holding "Retained" then "Abandoned", with the entry id to branch before, and the mock model
	 * that answers its runs (its first run gets "Skill done"; a row pushes the answers of later runs).
	 */
	async function seededSession(options: { costGate?: CostGateApi } = {}) {
		temp ??= TempDir.createSync("@pi-rpc-skill-session-");
		const manager = SessionManager.create(temp.path(), temp.path());
		manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
		const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
		await manager.ensureOnDisk();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const mock = createMockModel({ responses: [{ content: ["Skill done"] }] });
		const agent = new Agent({
			getApiKey: () => "test-key",
			streamFn: mock.stream,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
		});
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			...(options.costGate ? { costGate: options.costGate } : {}),
		});
		cleanups.push(() => session.dispose());
		return { session, modelRegistry, abandoned, mock };
	}

	/** Holds every API key lookup (prompt setup) until `release()`; `reached` resolves on the first one. */
	function holdApiKey(registry: ModelRegistry): { reached: Promise<void>; release: () => void } {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const getApiKey = registry.getApiKey.bind(registry);
		registry.getApiKey = async (...args) => {
			reached.resolve();
			await gate.promise;
			return getApiKey(...args);
		};
		cleanups.push(() => gate.resolve());
		return { reached: reached.promise, release: () => gate.resolve() };
	}

	interface ResultsObserver {
		frames: RpcPromptResultFrame[];
		reported: Promise<void>;
		otherEnded: Promise<void>;
		results: RpcPromptResults;
	}

	/** Creates an `RpcPromptResults` subscribed to `session`, matching rpc-mode's run-boundary observation. */
	function createResultsObserver(session: AgentSession): ResultsObserver {
		const frames: RpcPromptResultFrame[] = [];
		const reported = Promise.withResolvers<void>();
		const otherEnded = Promise.withResolvers<void>();
		const results = new RpcPromptResults(
			session,
			frame => {
				frames.push(frame);
				reported.resolve();
			},
			undefined,
			{ costCapRefusal: () => session.costCapRefusal },
		);
		session.subscribe(event => {
			results.observe(event);
			if (event.type === "agent_end") otherEnded.resolve();
		});
		return { frames, reported: reported.promise, otherEnded: otherEnded.promise, results };
	}

	function startUnrelatedRun(session: AgentSession): Promise<void> {
		return session.agent.prompt({
			role: "user",
			content: [{ type: "text", text: "Another run" }],
			attribution: "user",
			timestamp: Date.now(),
		});
	}

	/** Runs an unrelated agent turn and waits for `agent_end` so `results` caches its outcome on open tickets. */
	async function cacheUnrelatedRunOutcome(session: AgentSession, otherEnded: Promise<void>): Promise<void> {
		await startUnrelatedRun(session);
		await otherEnded;
	}

	/** Dispatches `/skill:reviewer go` through the real session, and collects the `prompt_result` frames. */
	function dispatchOverSession(
		session: AgentSession,
		id: string,
		images?: (typeof image)[],
		existing?: {
			observer: ResultsObserver;
			ticket: RpcPromptTicket;
			tracker?: RpcExtensionUserMessageTracker;
			followUps?: readonly string[];
		},
	) {
		const observer = existing?.observer ?? createResultsObserver(session);
		const ticket = existing?.ticket ?? observer.results.begin(id);
		const dispatched = dispatchRpcSkillPrompt({
			ticket,
			results: observer.results,
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				promptCustomMessage: (message, options) =>
					session.promptCustomMessage(message, { ...options, followUps: existing?.followUps }),
			},
			message: "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: () => {},
			extensionUserMessageTracker: existing?.tracker ?? new RpcExtensionUserMessageTracker(),
			images,
		});
		return { frames: observer.frames, reported: observer.reported, dispatched };
	}

	/** Holds the first image preparation call, then lets it normalize the real payload. */
	function holdImagePreparation() {
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		const normalize = imageLoading.normalizeModelContextImages;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (images, options) => {
			preparing.resolve();
			await prepared.promise;
			return normalize(images, options);
		});
		return { reached: preparing.promise, release: prepared.resolve };
	}

	function expectBranchDrop(frames: RpcPromptResultFrame[], id: string): void {
		expect(frames).toEqual([expect.objectContaining({ id, status: "aborted", agentInvoked: false })]);
	}

	test("reports a skill prompt a branch drops as aborted, not as a completed local command", async () => {
		const { session, modelRegistry, abandoned } = await seededSession();
		const gate = holdApiKey(modelRegistry);
		const { frames, reported, dispatched } = dispatchOverSession(session, "req_dropped");
		// Held in its setup until the branch has replaced the transcript it was sent to.
		await gate.reached;
		expect((await session.branch(abandoned)).cancelled).toBe(false);
		gate.release();

		expect(await dispatched).toEqual({ agentInvoked: true });
		await reported;
		expectBranchDrop(frames, "req_dropped");
	}, 20_000);

	test("keeps the completed result of a skill prompt the cost cap refuses", async () => {
		const refusal: CostCapRefusal = { spent: 2, cap: 1, message: "Cost cap reached" };
		const costGate: CostGateApi = {
			spent: refusal.spent,
			capped: true,
			onCapChange: () => () => {},
			check: () => refusal,
			admit: () => {
				throw new CostCapError(refusal);
			},
			record: () => {},
			meter: stream => stream,
		};
		const { session } = await seededSession({ costGate });
		const { frames, reported, dispatched } = dispatchOverSession(session, "req_capped");

		expect(await dispatched).toEqual({ agentInvoked: true });
		await reported;
		// A refusal that is not the branch's drop keeps the answer it gives with no fix at all.
		expect(frames).toEqual([expect.objectContaining({ id: "req_capped", agentInvoked: false, status: "completed" })]);
	}, 20_000);

	test("reports a branch drop as aborted even when another run has already yielded", async () => {
		const { session, modelRegistry, abandoned } = await seededSession();
		const observer = createResultsObserver(session);
		const ticket = observer.results.begin("req_other_run");
		// Another run yields and emits `agent_end` while this ticket is open, caching its completed outcome.
		await cacheUnrelatedRunOutcome(session, observer.otherEnded);
		const gate = holdApiKey(modelRegistry);
		const { frames, reported, dispatched } = dispatchOverSession(session, "req_other_run", undefined, {
			observer,
			ticket,
		});
		await gate.reached;
		expect((await session.branch(abandoned)).cancelled).toBe(false);
		gate.release();

		expect(await dispatched).toEqual({ agentInvoked: true });
		await reported;
		expectBranchDrop(frames, "req_other_run");
	}, 20_000);

	test("reports a branch drop of a skill prompt carrying images as aborted", async () => {
		const { session, abandoned } = await seededSession();
		const dropped: DroppedPrompt[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt));
		const observer = createResultsObserver(session);
		const ticket = observer.results.begin("req_images");
		// An unrelated run yields and caches its outcome on this ticket before the skill prompt enters setup.
		await cacheUnrelatedRunOutcome(session, observer.otherEnded);
		// The image exit is upstream of the API key: hold the preparation itself, or the row takes the
		// ordinary path instead of the one it names.
		const gate = holdImagePreparation();
		const followUps = ["An unsent follow-up for the skill"];
		const { frames, reported, dispatched } = dispatchOverSession(session, "req_images", [image], {
			observer,
			ticket,
			followUps,
		});
		try {
			await withTimeout(gate.reached, 5_000, "Skill prompt did not reach image preparation");
			expect((await session.branch(abandoned)).cancelled).toBe(false);
		} finally {
			gate.release();
		}

		expect(await dispatched).toEqual({ agentInvoked: true });
		await reported;
		expectBranchDrop(frames, "req_images");
		expect(dropped).toEqual([expect.objectContaining({ images: [image], followUps })]);
	}, 20_000);

	test.each(["without images", "with images"] as const)(
		"reports a plain prompt %s a branch drops as aborted, with an unrelated result cached",
		async type => {
			const { session, modelRegistry, abandoned } = await seededSession();
			const dropped: DroppedPrompt[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt));
			const observer = createResultsObserver(session);
			const ticket = observer.results.begin("req_plain");
			await cacheUnrelatedRunOutcome(session, observer.otherEnded);
			const images = type === "with images" ? [image] : undefined;
			const gate = images ? holdImagePreparation() : holdApiKey(modelRegistry);
			// Forward the same callbacks as the plain prompt command.
			const watched = watchAndReportPromptResult({
				ticket,
				startPrompt: (onPromptAdmitted, onPromptDropped) =>
					session.prompt("dropped by the branch", { images, onPromptAdmitted, onPromptDropped }),
				results: observer.results,
				onError: () => {},
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			});
			try {
				await withTimeout(gate.reached, 5_000, "Plain prompt did not reach its setup hold");
				expect((await session.branch(abandoned)).cancelled).toBe(false);
			} finally {
				gate.release();
			}

			await withTimeout(watched, 5_000, "Plain prompt did not acknowledge");
			await withTimeout(observer.reported, 5_000, "Plain prompt did not report a result");
			expectBranchDrop(observer.frames, "req_plain");
			if (images) expect(dropped.map(prompt => prompt.images)).toEqual([images]);
		},
		20_000,
	);

	test("reports a steer with an image a branch drops while it queues behind a live run as aborted, with an unrelated result cached", async () => {
		const { session, mock, abandoned } = await seededSession();
		const observer = createResultsObserver(session);
		const ticket = observer.results.begin("req_steer");
		await withTimeout(cacheUnrelatedRunOutcome(session, observer.otherEnded), 5_000, "No unrelated run result");
		// A second run stays in its model call across the branch, as an ordinary RPC branch may leave a run streaming.
		const streaming = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		mock.push(async () => {
			streaming.resolve();
			await answer.promise;
			return { content: ["Live done"] };
		});
		const running = startUnrelatedRun(session).catch((error: unknown) => error);
		try {
			await withTimeout(streaming.promise, 5_000, "The live run did not reach the model");
			// Behind a live run, a steer prepares its image while it is queued, after the prompt's own branch check.
			const gate = holdImagePreparation();
			// Forward the same callbacks as the plain prompt command.
			const watched = watchAndReportPromptResult({
				ticket,
				startPrompt: (onPromptAdmitted, onPromptDropped) =>
					session.prompt("steered behind the live run", {
						images: [image],
						streamingBehavior: "steer",
						onPromptAdmitted,
						onPromptDropped,
					}),
				results: observer.results,
				onError: () => {},
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			});
			try {
				await withTimeout(gate.reached, 5_000, "The steer did not reach its image preparation");
				expect(session.agent.state.isStreaming).toBe(true);
				expect((await session.branch(abandoned)).cancelled).toBe(false);
			} finally {
				gate.release();
			}

			await withTimeout(watched, 5_000, "The steer did not settle");
			await withTimeout(observer.reported, 5_000, "The steer did not report a result");
			expectBranchDrop(observer.frames, "req_steer");
			expect(session.getQueuedMessages().steering).toEqual([]);
		} finally {
			answer.resolve();
			await withTimeout(running, 5_000, "The live run did not finish");
		}
	}, 20_000);

	test("reports a known branch drop as aborted before its tracked extension task finishes", async () => {
		const { session, modelRegistry, abandoned } = await seededSession();
		const observer = createResultsObserver(session);
		const ticket = observer.results.begin("req_extension");
		await withTimeout(cacheUnrelatedRunOutcome(session, observer.otherEnded), 5_000, "No unrelated run result");
		const tracker = new RpcExtensionUserMessageTracker();
		const gate = holdApiKey(modelRegistry);
		const { frames, reported, dispatched } = dispatchOverSession(session, "req_extension", undefined, {
			observer,
			ticket,
			tracker,
		});
		const finishTask = Promise.withResolvers<void>();
		let task: Promise<void> | undefined;
		try {
			await withTimeout(gate.reached, 5_000, "Skill prompt did not reach the API key hold");
			// Keep the tracked send pending even after its Agent run returns.
			task = startUnrelatedRun(session).then(() => finishTask.promise);
			tracker.trackAgentMessageTask(task);
			expect((await session.branch(abandoned)).cancelled).toBe(false);
			gate.release();

			const acknowledgement = await withTimeout(dispatched, 5_000, "Skill prompt did not acknowledge");
			expect(acknowledgement).toEqual({ agentInvoked: true });
			await withTimeout(reported, 5_000, "Branch drop waited for the tracked extension task");
			expectBranchDrop(frames, "req_extension");
		} finally {
			gate.release();
			finishTask.resolve();
			if (task) await withTimeout(task, 5_000, "The extension send did not finish");
		}
	}, 20_000);

	test("keeps the completed result of a skill prompt a plain abort drops", async () => {
		const { session, modelRegistry } = await seededSession();
		const gate = holdApiKey(modelRegistry);
		const { frames, reported, dispatched } = dispatchOverSession(session, "req_abort");
		await gate.reached;
		// No branch: an ordinary abort keeps the answer it gives with no fix at all.
		await session.abort();
		gate.release();

		expect(await dispatched).toEqual({ agentInvoked: true });
		await reported;
		expect(frames).toEqual([expect.objectContaining({ id: "req_abort", agentInvoked: false, status: "completed" })]);
	}, 20_000);
});
