import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryData,
	getMemoryRoot,
	readStartupMemoryInstructions,
	stageAdvisorMemoryPromptForStartup,
	startMemoryStartupTask,
	trackStartupMemoryRender,
} from "@oh-my-pi/pi-coding-agent/memories";
import * as memoryStorage from "@oh-my-pi/pi-coding-agent/memories/storage";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDbPath, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import * as fileLocks from "@oh-my-pi/pi-utils/file-lock";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { restoreEnvValue } from "./helpers/settings-test-state";

interface SessionFixture {
	agentDir: string;
	sessionDir: string;
	sessionFile: string;
	settings: Settings;
	session: any;
	modelRegistry: any;
	model: Model;
	whenSettled: Promise<void>;
}

let sharedRoot: TempDir | undefined;

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>(res => {
		resolve = res;
	});
	return { promise, resolve };
}
async function makeTempDir(prefix: string): Promise<string> {
	const base = sharedRoot?.path() ?? os.tmpdir();
	const dir = path.join(base, `${prefix}-${Snowflake.next()}`);
	await fs.mkdir(dir, { recursive: true });
	return dir;
}

function createModel(id = "test-model"): Model {
	return {
		provider: "openai",
		id,
		name: id,
		contextWindow: 32_000,
	} as Model;
}

function createModelRegistry(model: Model): any {
	return {
		find: vi.fn(() => model),
		getAll: vi.fn(() => [model]),
		getApiKey: vi.fn(async () => "test-api-key"),
		resolver: vi.fn(() => async () => "test-api-key"),
	};
}

async function createFixture(
	overrides?: Partial<Record<string, unknown>>,
	sharedAgentDir?: string,
): Promise<SessionFixture> {
	const agentDir = sharedAgentDir ?? (await makeTempDir("memories-runtime-agent"));
	const sessionDir = path.join(agentDir, sharedAgentDir ? `sessions-${Snowflake.next()}` : "sessions");
	await fs.mkdir(sessionDir, { recursive: true });
	const sessionFile = path.join(sessionDir, "current-session.jsonl");
	await fs.writeFile(sessionFile, `${JSON.stringify({ type: "session", id: "current-thread", cwd: agentDir })}\n`);

	const settings = Settings.isolated({
		"memories.enabled": true,
		"memories.minRolloutIdleHours": 0,
		"memories.maxRolloutsPerStartup": 16,
		"memories.threadScanLimit": 64,
		"memories.phase2HeartbeatSeconds": 1,
		...overrides,
	});
	const model = createModel();
	const modelRegistry = createModelRegistry(model);
	const settled = deferred();
	const refreshBaseSystemPrompt = vi.fn(async () => {
		settled.resolve();
	});
	const session = {
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionDir: () => sessionDir,
			getSessionId: () => "current-thread",
			getCwd: () => agentDir,
			// Memories read past sessions through the session's storage; these are files.
			getStorage: () => new FileSessionStorage(),
		},
		settings,
		model,
		modelRegistry,
		refreshBaseSystemPrompt,
	};

	return { agentDir, sessionDir, sessionFile, settings, session, modelRegistry, model, whenSettled: settled.promise };
}

function startFixtureMemory(fx: SessionFixture): Promise<void> {
	const ended = Promise.withResolvers<void>();
	fx.session.endLocalMemoryStartup = () => ended.resolve();
	startMemoryStartupTask({
		session: fx.session,
		settings: fx.settings,
		modelRegistry: fx.modelRegistry,
		agentDir: fx.agentDir,
		taskDepth: 0,
	});
	return ended.promise;
}

async function consolidationInputs(
	fx: SessionFixture,
	id: string,
	memorySummary: string,
	skills: { name: string; content: string }[] = [],
) {
	await Bun.write(
		path.join(fx.sessionDir, `${id}.jsonl`),
		[
			JSON.stringify({ type: "session", id, cwd: fx.agentDir }),
			JSON.stringify({ type: "message", message: { role: "user", content: "remember this rollout" } }),
			"",
		].join("\n"),
	);
	return [
		createAssistantMessage(
			JSON.stringify({
				rollout_summary: "Rollout summary",
				rollout_slug: id,
				raw_memory: "Raw memory",
			}),
		),
		createAssistantMessage(
			JSON.stringify({
				memory_md: "# Memory\n\nConsolidated body",
				memory_summary: memorySummary,
				skills,
			}),
		),
	] as const;
}

interface ConsolidationJobRow {
	status: string;
	ownership_token: string;
	lease_until: number;
	last_error: string | null;
}

function consolidationClaim(fx: SessionFixture): ConsolidationJobRow | null {
	const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
	try {
		return db
			.query<ConsolidationJobRow, []>(
				"SELECT status, ownership_token, lease_until, last_error FROM jobs WHERE kind = 'memory_consolidate_global'",
			)
			.get();
	} finally {
		memoryStorage.closeMemoryDb(db);
	}
}

// Resolve any already-scheduled microtasks/macrotasks without a fixed wall delay.
const flushAsync = (): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, 0));

// Await the pipeline's completion signal (its final `refreshBaseSystemPrompt`)
// instead of polling, racing a generous timeout so a stalled regression fails
// loudly rather than hanging.
async function settle(promise: Promise<void>, label: string, timeoutMs = 3000): Promise<void> {
	let timer: Timer | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
	});
	try {
		await Promise.race([promise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

beforeAll(async () => {
	sharedRoot = await TempDir.create(`@memories-runtime-${Snowflake.next()}`);
});

afterAll(async () => {
	if (sharedRoot) {
		await Bun.sleep(0);
		await sharedRoot.remove();
	}
	sharedRoot = undefined;
});

describe("memories runtime", () => {
	let savedXdgData: string | undefined;
	let savedXdgState: string | undefined;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
		// Prevent getXdgDataPath/getXdgStatePath from resolving to real user data
		savedXdgData = process.env.XDG_DATA_HOME;
		savedXdgState = process.env.XDG_STATE_HOME;
		process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
		process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreEnvValue("XDG_DATA_HOME", savedXdgData);
		restoreEnvValue("XDG_STATE_HOME", savedXdgState);
	});

	test("startup gating follows memory.backend and skips subagents", async () => {
		const disabled = await createFixture({ "memories.enabled": false });
		const openSpy = vi.spyOn(memoryStorage, "openMemoryDb");
		startMemoryStartupTask({
			session: disabled.session,
			settings: disabled.settings,
			modelRegistry: disabled.modelRegistry,
			agentDir: disabled.agentDir,
			taskDepth: 0,
		});
		expect(openSpy).not.toHaveBeenCalled();
		const explicitlyOff = await createFixture({ "memory.backend": "off", "memories.enabled": true });
		startMemoryStartupTask({
			session: explicitlyOff.session,
			settings: explicitlyOff.settings,
			modelRegistry: explicitlyOff.modelRegistry,
			agentDir: explicitlyOff.agentDir,
			taskDepth: 0,
		});
		expect(openSpy).not.toHaveBeenCalled();

		const subagent = await createFixture({ "memories.enabled": true });
		startMemoryStartupTask({
			session: subagent.session,
			settings: subagent.settings,
			modelRegistry: subagent.modelRegistry,
			agentDir: subagent.agentDir,
			taskDepth: 1,
		});
		expect(openSpy).not.toHaveBeenCalled();
	});

	test("startup gating skips when DB is unavailable", async () => {
		const fx = await createFixture();
		vi.spyOn(memoryStorage, "openMemoryDb").mockImplementation(() => {
			throw new Error("db unavailable");
		});
		const stage1Spy = vi.spyOn(ai, "completeSimple");

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await flushAsync();
		expect(stage1Spy).not.toHaveBeenCalled();
	});

	test("the startup's prompt rebuild drops its commit when the conversation starts while it renders", async () => {
		const fx = await createFixture();
		const messages: unknown[] = [];
		fx.session.agent = { state: { messages } };
		const rebuilt = deferred();
		let commits: boolean | undefined;
		fx.session.refreshBaseSystemPrompt = vi.fn(async (commitIf?: () => boolean) => {
			// The session's first request goes out while the rebuild renders: its bytes are the ones the model
			// answers under, so a commit after it would leave the branch's newest reply recording a prompt digest
			// the session no longer holds.
			messages.push({ role: "user" });
			commits = commitIf?.() ?? true;
			rebuilt.resolve();
		});

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});
		await settle(rebuilt.promise, "the memory startup's prompt rebuild");

		expect(commits).toBe(false);
	});

	test("the startup's summary waits for a request that captured the prompt before its input reached the transcript", async () => {
		const fx = await createFixture();
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		const summaryFile = path.join(memoryRoot, "memory_summary.md");
		await Bun.write(summaryFile, "Summary the session started with");
		// The session's memory as its first prompt build left it, before the startup wrote the summary.
		const before = await buildMemoryToolDeveloperInstructions(fx.agentDir, fx.agentDir, fx.settings, fx.session);
		expect(before).toContain("Summary the session started with");
		await Bun.write(summaryFile, "Summary the startup consolidated");
		const messages: unknown[] = [];
		fx.session.agent = { state: { messages } };
		// A host that publishes a rebuild's state in that rebuild's commit, as `AgentSession` does.
		fx.session.basePromptCommitHook = true;
		fx.session.isStreaming = false;
		fx.session.awaitsStoredPrompt = false;
		fx.session.withholdsPromptChange = false;
		fx.session.runToolRegistryMutation = async (mutation: () => Promise<void>) => mutation();
		const advisorPrompts: (string | undefined)[] = [];
		fx.session.setAdvisorMemoryPrompt = (memoryPrompt: string | undefined) => {
			advisorPrompts.push(memoryPrompt);
		};
		// `AgentSession.promptUnanswered` reports what the transcript cannot: a primary call captured the prompt.
		let promptUnanswered = true;
		Object.defineProperty(fx.session, "promptUnanswered", { get: () => promptUnanswered });
		const rebuilt = deferred();
		let commits: boolean | undefined;
		let rendered: string | undefined;
		fx.session.refreshBaseSystemPrompt = vi.fn(
			async (commitIf?: () => boolean, options?: { onCommit?: () => void }) => {
				// The render reads the summary the startup offers.
				const build = await trackStartupMemoryRender(
					async () => ({
						instructions:
							readStartupMemoryInstructions(fx.session, fx.settings)?.instructions ??
							(await buildMemoryToolDeveloperInstructions(fx.agentDir, fx.agentDir, fx.settings, fx.session)),
					}),
					options?.onCommit,
				);
				rendered = build.instructions;
				// The session's first request captures the prompt while the rebuild renders, and goes to the
				// provider before its input reaches the transcript: `agent.state.messages` is still empty, and
				// `AgentSession.promptUnanswered` is already false (`SessionTools.recordPrimaryModelCall`).
				promptUnanswered = false;
				commits = commitIf?.() ?? true;
				if (commits) options?.onCommit?.();
				rebuilt.resolve();
			},
		);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});
		await settle(rebuilt.promise, "the memory startup's prompt rebuild");

		expect(messages).toEqual([]);
		expect(commits).toBe(false);
		expect(fx.session.refreshBaseSystemPrompt).toHaveBeenCalledTimes(1);
		// Only the startup's own render sees the summary it offers.
		expect(rendered).toContain("Summary the startup consolidated");
		// The commit was dropped, so the session's memory, `/memory view` and the advisors are as they were.
		expect(await buildMemoryToolDeveloperInstructions(fx.agentDir, fx.agentDir, fx.settings, fx.session)).toBe(
			before,
		);
		expect(advisorPrompts).toEqual([]);
	});

	test("a rebuild that takes in a held change renders the startup's summary too", async () => {
		const fx = await createFixture();
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		// The session's memory as its first prompt build left it: without this the renders below would read the
		// files and find the summary whether or not they are the startup's own.
		expect(await buildMemoryToolDeveloperInstructions(fx.agentDir, fx.agentDir, fx.settings, fx.session)).toBe(
			undefined,
		);
		await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), "Summary the startup consolidated");
		fx.session.agent = { state: { messages: [] } };
		fx.session.basePromptCommitHook = true;
		fx.session.promptUnanswered = true;
		fx.session.isStreaming = false;
		fx.session.awaitsStoredPrompt = false;
		// The base withholds a change: the first rebuild keeps it held and renders nothing of its own, and the
		// rebuild that takes the change in is the one that can carry the summary.
		fx.session.withholdsPromptChange = true;
		fx.session.setAdvisorMemoryPrompt = () => {};
		fx.session.runToolRegistryMutation = async (mutation: () => Promise<void>) => mutation();
		const rendered: (string | undefined)[] = [];
		const rebuilt = deferred();
		fx.session.refreshBaseSystemPrompt = vi.fn(
			async (commitIf?: () => boolean, options?: { onCommit?: () => void; preserveHeldSettings?: boolean }) => {
				const build = await trackStartupMemoryRender(
					async () => ({ instructions: readStartupMemoryInstructions(fx.session, fx.settings)?.instructions }),
					options?.onCommit,
				);
				rendered.push(build.instructions);
				if (options?.preserveHeldSettings) return;
				if (commitIf?.()) build.startupMemory?.publish();
				fx.session.withholdsPromptChange = false;
				rebuilt.resolve();
			},
		);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});
		await settle(rebuilt.promise, "the memory startup's prompt rebuilds");

		// Both the rebuild that kept the change held and the one that took it in render the startup's summary.
		expect(rendered.map(render => render?.includes("Summary the startup consolidated") === true)).toEqual([
			true,
			true,
		]);
		expect(await buildMemoryToolDeveloperInstructions(fx.agentDir, fx.agentDir, fx.settings, fx.session)).toBe(
			rendered[1],
		);
	});

	test("the advisors' memory block of the startup's render waits for that render's commit", async () => {
		const fx = await createFixture();
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), "Summary the startup consolidated");
		fx.session.agent = { state: { messages: [] } };
		fx.session.basePromptCommitHook = true;
		fx.session.isStreaming = false;
		fx.session.awaitsStoredPrompt = false;
		fx.session.withholdsPromptChange = false;
		fx.session.runToolRegistryMutation = async (mutation: () => Promise<void>) => mutation();
		const advisorPrompts: (string | undefined)[] = [];
		fx.session.setAdvisorMemoryPrompt = (memoryPrompt: string | undefined) => {
			advisorPrompts.push(memoryPrompt);
		};
		let promptUnanswered = true;
		Object.defineProperty(fx.session, "promptUnanswered", { get: () => promptUnanswered });
		const rebuilt = deferred();
		let held: boolean | undefined;
		fx.session.refreshBaseSystemPrompt = vi.fn(
			async (commitIf?: () => boolean, options?: { onCommit?: () => void }) => {
				const { startupMemory } = await trackStartupMemoryRender(async () => {
					const stage = stageAdvisorMemoryPromptForStartup(fx.session);
					held = stage !== undefined;
					const instructions = readStartupMemoryInstructions(fx.session, fx.settings)?.instructions;
					stage?.("advisor block of the startup's render", true);
					return { instructions };
				}, options?.onCommit);
				promptUnanswered = false;
				if ((commitIf?.() ?? true) && startupMemory?.canInstall(options?.onCommit)) startupMemory.publish();
				rebuilt.resolve();
			},
		);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});
		await settle(rebuilt.promise, "the memory startup's prompt rebuild");

		expect(held).toBe(true);
		// The commit was dropped, so the advisors keep the memory they had.
		expect(advisorPrompts).toEqual([]);
		// The control: a render that is not the startup's hands the block over at once, as it always did.
		expect(stageAdvisorMemoryPromptForStartup(fx.session)).toBeUndefined();
	});

	for (const provider of ["openai", "synthetic", "kimi-code"]) {
		test(`persistent 429 defers ${provider} stage1 after one bounded HTTP retry budget`, async () => {
			const fx = await createFixture();
			const model = buildModel({
				id: `memory-429-${provider}`,
				name: "Memory 429",
				api: "openai-completions",
				provider,
				baseUrl: "https://api.openai.test/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32_000,
				maxTokens: 4096,
				...(provider === "kimi-code" ? { compat: { kimiApiFormat: "openai" } } : {}),
			});
			fx.session.model = model;
			fx.modelRegistry.getAll = vi.fn(() => [model]);
			await fs.writeFile(
				path.join(fx.sessionDir, "thread-429.jsonl"),
				`${JSON.stringify({ type: "session", id: "thread-429", cwd: fx.agentDir })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "remember this" } })}\n`,
			);
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async () =>
						new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } }), {
							status: 429,
							headers: { "retry-after": "0" },
						}),
					{ preconnect: fetch.preconnect },
				),
			);

			startMemoryStartupTask({
				session: fx.session,
				settings: fx.settings,
				modelRegistry: fx.modelRegistry,
				agentDir: fx.agentDir,
				taskDepth: 0,
			});
			await settle(fx.whenSettled, "rate-limited memory extraction");

			expect(fetchSpy).toHaveBeenCalledTimes(3);
			expect(await Bun.file(path.join(getMemoryRoot(fx.agentDir, fx.agentDir), "raw_memories.md")).exists()).toBe(
				false,
			);
		});
	}

	test.each(["ordinary", "symlink", "read-only"] as const)(
		"writes consolidated outputs to a %s destination",
		async destination => {
			const fx = await createFixture();
			const rolloutPath = path.join(fx.sessionDir, "thread-a.jsonl");
			const rolloutRows = [
				{ type: "session", id: "thread-a", cwd: fx.agentDir },
				{ type: "message", message: { role: "user", content: "summarize this rollout" } },
			];
			await fs.writeFile(rolloutPath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);
			const memoryRoot = getMemoryRoot(fx.agentDir, fx.agentDir);
			const skillDir = path.join(memoryRoot, "skills", "deploy-playbook");
			const summary = path.join(memoryRoot, "memory_summary.md");
			const target = path.join(fx.agentDir, "summary-target.md");
			await Bun.write(path.join(skillDir, "obsolete", "old.txt"), "obsolete generated file");
			await Bun.write(path.join(memoryRoot, "skills", "stale", "SKILL.md"), "obsolete skill");
			if (destination === "symlink") {
				await Bun.write(target, "An older linked summary that is longer than the consolidated summary.");
				await fs.symlink(target, summary);
			} else if (destination === "read-only") {
				await Bun.write(summary, "protected original");
				await fs.chmod(summary, 0o444);
				await expect(fs.writeFile(summary, "must fail")).rejects.toMatchObject({ code: "EACCES" });
			}

			const completeSpy = vi
				.spyOn(ai, "completeSimple")
				.mockResolvedValueOnce({
					stopReason: "end_turn",
					content: [
						{
							type: "text",
							text: JSON.stringify({
								rollout_summary: "Rollout summary A",
								rollout_slug: "thread-a-rollout",
								raw_memory: "Raw memory A",
							}),
						},
					],
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
				} as any)
				.mockResolvedValueOnce({
					stopReason: "end_turn",
					content: [
						{
							type: "text",
							text: JSON.stringify({
								memory_md: "# Memory\n\nConsolidated body",
								memory_summary: "Consolidated summary",
								skills: [
									{
										name: "deploy-playbook",
										content: "# Deploy\nUse blue/green.",
										scripts: [{ path: "deploy.sh", content: "#!/bin/sh\nprintf deploy" }],
										templates: [{ path: "config.txt", content: "target=blue" }],
										examples: [{ path: "first.txt", content: "First deployment" }],
									},
								],
							}),
						},
					],
				} as any);

			startMemoryStartupTask({
				session: fx.session,
				settings: fx.settings,
				modelRegistry: fx.modelRegistry,
				agentDir: fx.agentDir,
				taskDepth: 0,
			});

			await settle(fx.whenSettled, "phase1->phase2 pipeline");
			const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
			const job = db
				.query<{ status: string; last_error: string | null }, []>(
					"SELECT status, last_error FROM jobs WHERE kind = 'memory_consolidate_global'",
				)
				.get();
			memoryStorage.closeMemoryDb(db);
			if (destination === "read-only") {
				expect({ status: job?.status, content: await Bun.file(summary).text() }).toEqual({
					status: "error",
					content: "protected original",
				});
				expect(job?.last_error).toContain("EACCES");
				expect((await fs.stat(summary)).mode & 0o777).toBe(0o444);
				return;
			}
			if (destination === "symlink") {
				expect({
					symlink: (await fs.lstat(summary)).isSymbolicLink(),
					target: await Bun.file(target).text(),
				}).toEqual({ symlink: true, target: "Consolidated summary\n" });
			}
			expect(job?.status).toBe("done");
			expect((await fs.readFile(path.join(memoryRoot, "MEMORY.md"), "utf8")).trim()).toBe(
				"# Memory\n\nConsolidated body",
			);
			expect((await fs.readFile(path.join(memoryRoot, "memory_summary.md"), "utf8")).trim()).toBe(
				"Consolidated summary",
			);
			expect(
				(await fs.readFile(path.join(memoryRoot, "skills", "deploy-playbook", "SKILL.md"), "utf8")).trim(),
			).toBe("# Deploy\nUse blue/green.");
			expect(await Bun.file(path.join(skillDir, "scripts", "deploy.sh")).text()).toBe("#!/bin/sh\nprintf deploy\n");
			expect(await Bun.file(path.join(skillDir, "templates", "config.txt")).text()).toBe("target=blue\n");
			expect(await Bun.file(path.join(skillDir, "examples", "first.txt")).text()).toBe("First deployment\n");
			expect(await fs.readdir(path.dirname(skillDir))).toEqual(["deploy-playbook"]);
			expect((await fs.readdir(skillDir)).sort()).toEqual(["SKILL.md", "examples", "scripts", "templates"]);
			expect(
				(await fs.readdir(path.dirname(memoryRoot))).filter(name => name.startsWith(".consolidation-")),
			).toEqual([]);
			expect(fx.session.refreshBaseSystemPrompt).toHaveBeenCalledTimes(1);
			expect(ai.completeSimple).toHaveBeenCalled();
			expect(ai.completeSimple).toHaveBeenCalledTimes(2);
			const phase2Prompt = completeSpy.mock.calls[1]?.[1];
			expect(phase2Prompt?.systemPrompt?.[0]).toContain("memory-stage-two consolidator");
		},
	);

	test.each(["slow write", "ENOSPC", "EFBIG", "zero umask"] as const)("writes a summary with %s", async outcome => {
		const fx = await createFixture();
		const root = getMemoryRoot(fx.agentDir, fx.agentDir);
		const summary = path.join(root, "memory_summary.md");
		const previous = "The summary before consolidation";
		const fresh = outcome === "slow write" ? "x".repeat(48 * 1024) : "Consolidated π";
		const writeError = outcome === "ENOSPC" || outcome === "EFBIG" ? outcome : undefined;
		if (writeError) await Bun.write(summary, previous);
		await Bun.write(
			path.join(fx.sessionDir, "summary-write-thread.jsonl"),
			[
				JSON.stringify({ type: "session", id: "summary-write-thread", cwd: fx.agentDir }),
				JSON.stringify({ type: "message", message: { role: "user", content: "remember this rollout" } }),
				"",
			].join("\n"),
		);
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						rollout_summary: "Summary of the rollout",
						rollout_slug: "summary-write",
						raw_memory: "Raw memory",
					}),
				),
			)
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						memory_md: "# Memory\n\nConsolidated body",
						memory_summary: fresh,
						skills: [],
					}),
				),
			);

		const observations: { before?: string; clear?: string; rootAfterClear?: boolean } = {};
		let clearElapsedMs = Infinity;
		const clearWhilePending = () => {
			// Keep the filesystem operation pending until a second process attempts the real clear.
			const clear = Bun.spawnSync(
				[
					process.execPath,
					"-e",
					`
					import { Database } from "bun:sqlite";
					import { clearMemoryData } from "./src/memories";
					const exec = Database.prototype.exec;
					Database.prototype.exec = function (sql, ...bindings) {
						return exec.call(this, sql === "PRAGMA busy_timeout = 5000" ? "PRAGMA busy_timeout = 1000" : sql, ...bindings);
					};
					const start = performance.now();
					try {
						await clearMemoryData(Bun.argv[1], Bun.argv[1]);
						console.log("cleared");
					} catch (error) {
						console.log(error.code ?? String(error));
					}
					console.log(performance.now() - start);
				`,
					fx.agentDir,
				],
				{ cwd: path.join(import.meta.dir, ".."), stderr: "inherit" },
			);
			const [status, elapsed] = clear.stdout.toString().trim().split("\n");
			observations.clear = status;
			clearElapsedMs = Number(elapsed);
			observations.rootAfterClear = fsSync.existsSync(root);
		};
		const beforeWrite = () => {
			if (writeError) {
				observations.before = fsSync.readFileSync(summary, "utf8");
				throw Object.assign(new Error(`${writeError}: first byte could not be written`), { code: writeError });
			}
			if (outcome === "slow write") clearWhilePending();
		};
		const open = fs.open;
		vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			if (file !== summary) return open(file, flags, mode);
			const umask = outcome === "zero umask" ? process.umask(0) : process.umask();
			try {
				const handle = await open(file, flags, mode);
				const write = handle.writeFile.bind(handle);
				vi.spyOn(handle, "writeFile").mockImplementationOnce(async (data, options) => {
					beforeWrite();
					await write(data, options);
				});
				return handle;
			} finally {
				process.umask(umask);
			}
		});

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});
		await settle(fx.whenSettled, "the summary write to settle");
		if (outcome === "slow write") {
			const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
			const claim = db.query("SELECT status FROM jobs WHERE kind = 'memory_consolidate_global'").get();
			memoryStorage.closeMemoryDb(db);
			expect({ ...observations, rootAfterStartup: fsSync.existsSync(root), claim }).toEqual({
				clear: "cleared",
				rootAfterClear: false,
				rootAfterStartup: false,
				claim: null,
			});
			expect(clearElapsedMs).toBeLessThan(1000);
		} else if (writeError) {
			const instructions = await buildMemoryToolDeveloperInstructions(
				fx.agentDir,
				fx.agentDir,
				fx.settings,
				fx.session,
			);
			expect({
				before: observations.before,
				after: await fs.readFile(summary, "utf8"),
				promptPreserved: instructions?.includes(previous) ?? false,
			}).toEqual({ before: previous, after: previous, promptPreserved: true });
		} else {
			expect((await fs.stat(summary)).mode & 0o777).toBe(0o664);
			expect(await fs.readFile(summary, "utf8")).toBe(`${fresh}\n`);
		}
	});

	test.each(["a user rename", "a replacement consolidation"] as const)(
		"%s survives an older summary write that resumes after a clear",
		async replacement => {
			const fx = await createFixture();
			const next = await createFixture(undefined, fx.agentDir);
			const root = getMemoryRoot(fx.agentDir, fx.agentDir);
			const summary = path.join(root, "memory_summary.md");
			const [oldRollout, oldConsolidation] = await consolidationInputs(fx, "old-summary", "Old summary");
			const [newRollout, newConsolidation] = await consolidationInputs(next, "fresh-summary", "Fresh summary");
			vi.spyOn(ai, "completeSimple")
				.mockResolvedValueOnce(oldRollout)
				.mockResolvedValueOnce(oldConsolidation)
				.mockResolvedValueOnce(newRollout)
				.mockResolvedValueOnce(newConsolidation);
			const writing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let paused = false;
			const open = fs.open;
			vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
				const handle = await open(file, flags, mode);
				if (file === summary && !paused) {
					paused = true;
					const write = handle.writeFile.bind(handle);
					vi.spyOn(handle, "writeFile").mockImplementationOnce(async (data, options) => {
						writing.resolve();
						await release.promise;
						await write(data, options);
					});
				}
				return handle;
			});
			const old = startFixtureMemory(fx);
			let expected: string;
			try {
				await writing.promise;
				await clearMemoryData(fx.agentDir, fx.agentDir);
				expect(fsSync.existsSync(root)).toBe(false);
				if (replacement === "a user rename") {
					expected = "User's replacement\n";
					const source = path.join(fx.agentDir, "user-summary.md");
					await Bun.write(source, expected);
					await fs.mkdir(root, { recursive: true });
					await fs.rename(source, summary);
				} else {
					expected = "Fresh summary\n";
					await startFixtureMemory(next);
					expect(consolidationClaim(next)?.status).toBe("done");
				}
				expect(await fs.readFile(summary, "utf8")).toBe(expected);
			} finally {
				release.resolve();
				await old;
			}
			expect(await fs.readFile(summary, "utf8").catch(error => error.code)).toBe(expected);
		},
	);

	test("a newer skill survives an older consolidation's pending removal", async () => {
		const fx = await createFixture();
		const next = await createFixture(undefined, fx.agentDir);
		const root = getMemoryRoot(fx.agentDir, fx.agentDir);
		const skillDir = path.join(root, "skills", "shared-skill");
		const skill = path.join(skillDir, "SKILL.md");
		await Bun.write(skill, "Stale skill\n");
		const [oldRollout, oldConsolidation] = await consolidationInputs(fx, "old-skill", "Old summary");
		const [newRollout, newConsolidation] = await consolidationInputs(next, "fresh-skill", "Fresh summary", [
			{ name: "shared-skill", content: "Fresh skill" },
		]);
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(oldRollout)
			.mockResolvedValueOnce(oldConsolidation)
			.mockResolvedValueOnce(newRollout)
			.mockResolvedValueOnce(newConsolidation);
		const removePending = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const rm = fs.rm;
		vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
			if (file === skillDir) {
				removePending.resolve();
				await release.promise;
			}
			await rm(file, options);
		});
		const old = startFixtureMemory(fx);
		try {
			await removePending.promise;
			const locked = fileLocks.isFileLockHeld(root);
			const clear = clearMemoryData(fx.agentDir, fx.agentDir);
			// If the old removal is inside the lock, let it finish before the clear.
			// If it is outside the lock, publish the replacement while the old removal is still paused.
			if (locked) release.resolve();
			await clear;
			if (locked) await old;
			await startFixtureMemory(next);
			expect(consolidationClaim(next)?.status).toBe("done");
			expect(await fs.readFile(skill, "utf8")).toBe("Fresh skill\n");
		} finally {
			release.resolve();
			await old;
		}
		expect({
			skill: await fs.readFile(skill, "utf8").catch(error => error.code),
			job: consolidationClaim(next)?.status,
		}).toEqual({ skill: "Fresh skill\n", job: "done" });
	});

	test.skipIf(process.platform === "win32")(
		"writes MEMORY.md to a pipe with a reader and completes consolidation",
		async () => {
			const fx = await createFixture();
			const root = getMemoryRoot(fx.agentDir, fx.agentDir);
			const fifo = path.join(fx.agentDir, "body.pipe");
			await fs.mkdir(root, { recursive: true });
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			await fs.symlink(fifo, path.join(root, "MEMORY.md"));
			const [rollout, consolidated] = await consolidationInputs(fx, "pipe-reader", "Consolidated summary");
			vi.spyOn(ai, "completeSimple").mockResolvedValueOnce(rollout).mockResolvedValueOnce(consolidated);
			const reader = await fs.open(fifo, fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK);
			try {
				await startFixtureMemory(fx);
				const buffer = Buffer.alloc(1024);
				const { bytesRead } = await reader.read(buffer, 0, buffer.length, null);
				const job = consolidationClaim(fx);
				expect({ body: buffer.toString("utf8", 0, bytesRead), job: job?.status, error: job?.last_error }).toEqual({
					body: "# Memory\n\nConsolidated body\n",
					job: "done",
					error: null,
				});
			} finally {
				await reader.close();
			}
		},
	);

	test("a clear waits for locked directory creation and removes the directory", async () => {
		const fx = await createFixture();
		const root = getMemoryRoot(fx.agentDir, fx.agentDir);
		const summaries = path.join(root, "rollout_summaries");
		const [rollout, consolidated] = await consolidationInputs(fx, "late-directory", "Consolidated summary");
		vi.spyOn(ai, "completeSimple").mockResolvedValueOnce(rollout).mockResolvedValueOnce(consolidated);
		const creating = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let created = false;
		const mkdir = fs.mkdir;
		vi.spyOn(fs, "mkdir").mockImplementation((async (...args: unknown[]) => {
			if (args[0] !== summaries) return Reflect.apply(mkdir, fs, args);
			creating.resolve();
			await release.promise;
			const result: unknown = await Reflect.apply(mkdir, fs, args);
			created = fsSync.existsSync(summaries);
			return result;
		}) as typeof fs.mkdir);
		const clearStarted = Promise.withResolvers<"lock" | "database">();
		let clearing = false;
		const acquire = fileLocks.acquireFileLock;
		vi.spyOn(fileLocks, "acquireFileLock").mockImplementation((file, options) => {
			const lock = acquire(file, options);
			if (clearing && file === root) clearStarted.resolve("lock");
			return lock;
		});
		const clearRows = memoryStorage.clearMemoryData;
		vi.spyOn(memoryStorage, "clearMemoryData").mockImplementation((db, cwd) => {
			clearRows(db, cwd);
			clearStarted.resolve("database");
		});
		const startup = startFixtureMemory(fx);
		let beforeRelease: { first: string; status: string | null } | undefined;
		let clear: Promise<void> | undefined;
		try {
			await creating.promise;
			clearing = true;
			clear = clearMemoryData(fx.agentDir, fx.agentDir);
			beforeRelease = { first: await clearStarted.promise, status: consolidationClaim(fx)?.status ?? null };
		} finally {
			release.resolve();
			await clear;
			await startup;
		}
		expect({
			beforeRelease,
			created,
			rootAfterClear: fsSync.existsSync(root),
			claim: consolidationClaim(fx),
		}).toEqual({
			beforeRelease: { first: "lock", status: "running" },
			created: true,
			rootAfterClear: false,
			claim: null,
		});
	});

	test.skipIf(process.platform === "win32")(
		"a readerless summary pipe does not block a clear from another process",
		async () => {
			const fx = await createFixture();
			// The request has already bound its prompt, so startup will not read the summary back.
			fx.session.promptUnanswered = false;
			const startupEnded = Promise.withResolvers<void>();
			fx.session.endLocalMemoryStartup = () => startupEnded.resolve();
			const root = getMemoryRoot(fx.agentDir, fx.agentDir);
			const fifo = path.join(fx.agentDir, "summary.pipe");
			await fs.mkdir(root, { recursive: true });
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			await fs.symlink(fifo, path.join(root, "memory_summary.md"));
			await Bun.write(
				path.join(fx.sessionDir, "pipe-thread.jsonl"),
				[
					JSON.stringify({ type: "session", id: "pipe-thread", cwd: fx.agentDir }),
					JSON.stringify({ type: "message", message: { role: "user", content: "remember this rollout" } }),
					"",
				].join("\n"),
			);
			vi.spyOn(ai, "completeSimple")
				.mockResolvedValueOnce(
					createAssistantMessage(
						JSON.stringify({
							rollout_summary: "Summary of the rollout",
							rollout_slug: "pipe",
							raw_memory: "Raw memory",
						}),
					),
				)
				.mockResolvedValueOnce(
					createAssistantMessage(
						JSON.stringify({
							memory_md: "# Memory\n\nConsolidated body",
							memory_summary: "Consolidated summary",
							skills: [],
						}),
					),
				);

			const summary = path.join(root, "memory_summary.md");
			const clear = Bun.spawn(
				[
					process.execPath,
					"-e",
					`
				import { closeSync, constants, openSync } from "node:fs";
				import { clearMemoryData } from "./src/memories";
				const [, agentDir, fifo] = Bun.argv;
				const input = Bun.stdin.stream().getReader();
				console.log("ready");
				if (!(await input.read()).done) {
					try {
						await clearMemoryData(agentDir, agentDir);
						console.log("cleared");
					} catch (error) {
						console.log(error.code ?? String(error));
					}
				} else {
					// Let a regressed blocking open finish after the test deadline.
					closeSync(openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK));
				}
			`,
					fx.agentDir,
					fifo,
				],
				{ cwd: path.join(import.meta.dir, ".."), stdin: "pipe", stdout: "pipe", stderr: "inherit" },
			);
			let openError: string | undefined;
			const output = clear.stdout.pipeThrough(new TextDecoderStream()).getReader();
			try {
				expect((await output.read()).value).toBe("ready\n");
				const open = fs.open;
				vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
					if (file !== summary) return open(file, flags, mode);
					try {
						return await open(file, flags, mode);
					} catch (error) {
						openError = (error as NodeJS.ErrnoException).code;
						throw error;
					}
				});
				startMemoryStartupTask({
					session: fx.session,
					settings: fx.settings,
					modelRegistry: fx.modelRegistry,
					agentDir: fx.agentDir,
					taskDepth: 0,
				});
				await settle(startupEnded.promise, "startup with a readerless summary pipe");
				clear.stdin.write("clear\n");
				clear.stdin.flush();
			} finally {
				clear.stdin.end();
				await clear.exited;
			}
			expect(clear.exitCode).toBe(0);
			expect({
				openError,
				clear: (await output.read()).value?.trim(),
				rootExists: fsSync.existsSync(root),
			}).toEqual({
				openError: "ENXIO",
				clear: "cleared",
				rootExists: false,
			});
		},
	);

	test.each([
		"clear during model response",
		"clear during disk writes",
		"keep during disk writes",
		"renew lease",
	] as const)("consolidation respects its claim when the project must %s", async outcome => {
		const fx = await createFixture();
		const rolloutRows = [
			{ type: "session", id: "cleared-thread", cwd: fx.agentDir },
			{ type: "message", message: { role: "user", content: "remember this rollout" } },
		];
		await Bun.write(
			path.join(fx.sessionDir, "cleared-thread.jsonl"),
			rolloutRows.map(row => JSON.stringify(row)).join("\n"),
		);
		const consolidating = Promise.withResolvers<void>();
		const respond = Promise.withResolvers<void>();
		const root = getMemoryRoot(fx.agentDir, fx.agentDir);
		const summaryPath = path.join(root, "memory_summary.md");
		const bodyPath = path.join(root, "MEMORY.md");
		const heartbeatRenewed = Promise.withResolvers<void>();
		let modelWaiting = false;
		const diskWrites: { body: string; ownershipToken: string }[] = [];
		const heartbeat = memoryStorage.heartbeatGlobalJob;
		const observeDiskWrite = outcome === "clear during disk writes" || outcome === "keep during disk writes";
		const shouldClear = outcome === "clear during model response" || outcome === "clear during disk writes";
		if (observeDiskWrite) {
			const open = fs.open;
			vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
				const handle = await open(file, flags, mode);
				if (file !== bodyPath) return handle;
				const write = handle.writeFile.bind(handle);
				vi.spyOn(handle, "writeFile").mockImplementationOnce(async (data, options) => {
					await write(data, options);
					const claim = consolidationClaim(fx);
					if (!claim) throw new Error("Expected the active consolidation claim");
					diskWrites.push({ body: await fs.readFile(bodyPath, "utf8"), ownershipToken: claim.ownership_token });
					if (shouldClear) await clearMemoryData(fx.agentDir, fx.agentDir);
				});
				return handle;
			});
		}
		if (outcome === "renew lease") {
			vi.spyOn(memoryStorage, "heartbeatGlobalJob").mockImplementation((db, params) => {
				const renewed = heartbeat(db, params);
				if (renewed && modelWaiting) heartbeatRenewed.resolve();
				return renewed;
			});
		}
		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						rollout_summary: "Rollout summary",
						rollout_slug: "cleared-rollout",
						raw_memory: "Raw memory",
					}),
				),
			)
			.mockImplementationOnce(async () => {
				modelWaiting = true;
				consolidating.resolve();
				await respond.promise;
				modelWaiting = false;
				return createAssistantMessage(
					JSON.stringify({
						memory_md: "# Memory\n\nOld body",
						memory_summary: "Summary of cleared memory",
						skills: [{ name: "example", content: "# Example\n\nConsolidated skill" }],
					}),
				);
			});
		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});
		const summary = Bun.file(summaryPath);
		const body = Bun.file(bodyPath);
		const skill = Bun.file(path.join(root, "skills", "example", "SKILL.md"));
		const readClaim = () => consolidationClaim(fx);
		let claimedToken = "";
		try {
			await settle(consolidating.promise, "the consolidation model call");
			expect(completeSpy.mock.calls[1]?.[1].systemPrompt?.[0]).toContain("memory-stage-two consolidator");
			const claim = readClaim();
			expect(claim?.status).toBe("running");
			claimedToken = claim?.ownership_token ?? "";
			if (outcome === "renew lease") {
				await settle(heartbeatRenewed.promise, "an extension of the consolidation lease", 5000);
				const renewed = readClaim();
				expect(renewed?.ownership_token).toBe(claim?.ownership_token);
				expect(renewed?.lease_until ?? 0).toBeGreaterThan(claim?.lease_until ?? 0);
			}
			if (outcome === "clear during model response") {
				await clearMemoryData(fx.agentDir, fx.agentDir);
				expect(readClaim()).toBeNull();
				expect(await body.exists()).toBe(false);
				expect(await summary.exists()).toBe(false);
			}
		} finally {
			respond.resolve();
			await settle(fx.whenSettled, "startup after the project clear");
		}
		if (observeDiskWrite) {
			expect(diskWrites[0]?.body).toBe("# Memory\n\nOld body\n");
			expect(diskWrites[0]?.ownershipToken).toBe(claimedToken);
		}
		expect({
			status: readClaim()?.status ?? null,
			body: await body.exists(),
			summary: await summary.exists(),
			skill: await skill.exists(),
		}).toEqual(
			shouldClear
				? { status: null, body: false, summary: false, skill: false }
				: { status: "done", body: true, summary: true, skill: true },
		);
	});

	test("a clear before writing raw memories leaves the project memory removed", async () => {
		const fx = await createFixture();
		const root = getMemoryRoot(fx.agentDir, fx.agentDir);
		const summaries = path.join(root, "rollout_summaries");
		const rawPath = path.join(root, "raw_memories.md");
		const fact = "Remember the cleared fact";
		await Bun.write(
			path.join(fx.sessionDir, "cleared-raw-thread.jsonl"),
			[
				JSON.stringify({ type: "session", id: "cleared-raw-thread", cwd: fx.agentDir }),
				JSON.stringify({ type: "message", message: { role: "user", content: fact } }),
				"",
			].join("\n"),
		);
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						rollout_summary: "Summary of the rollout",
						rollout_slug: "cleared-raw",
						raw_memory: fact,
					}),
				),
			)
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						memory_md: "# Memory\n\nConsolidated body",
						memory_summary: "Consolidated summary",
						skills: [],
					}),
				),
			);
		const beforeRawWrite = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const readdir = fs.readdir;
		vi.spyOn(fs, "readdir").mockImplementation((async (...args: unknown[]) => {
			const result: unknown = await Reflect.apply(readdir, fs, args);
			if (args[0] === summaries) {
				beforeRawWrite.resolve();
				await release.promise;
			}
			return result;
		}) as typeof fs.readdir);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});
		try {
			await settle(beforeRawWrite.promise, "the rollout summary listing before raw memory is written");
			expect(fsSync.existsSync(root)).toBe(true);
			expect(fsSync.existsSync(rawPath)).toBe(false);
			const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
			try {
				expect(memoryStorage.listStage1OutputsForGlobal(db, 1, fx.agentDir)[0]?.rawMemory).toBe(fact);
			} finally {
				memoryStorage.closeMemoryDb(db);
			}
			await clearMemoryData(fx.agentDir, fx.agentDir);
			expect(fsSync.existsSync(root)).toBe(false);
		} finally {
			release.resolve();
			await settle(fx.whenSettled, "startup after the raw-memory clear");
		}
		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		const claim = db.query("SELECT status FROM jobs WHERE kind = 'memory_consolidate_global'").get();
		memoryStorage.closeMemoryDb(db);
		expect({
			root: fsSync.existsSync(root),
			claim,
			containsClearedFact: fsSync.existsSync(rawPath) && (await fs.readFile(rawPath, "utf8")).includes(fact),
		}).toEqual({ root: false, claim: null, containsClearedFact: false });
		expect(complete).toHaveBeenCalledTimes(1);
	});

	test("clamps stage1 and phase2 reasoning effort against the model's supported range", async () => {
		// Regression for #1480: memory pipeline hardcoded `Effort.Low`/`Effort.Medium`,
		// which `requireSupportedEffort` rejects on models whose supported range starts
		// above `low` (e.g. deepseek-v4-pro → [high, xhigh]). The fix routes both call
		// sites through `clampThinkingLevelForModel`, lifting the requested effort to
		// the model's floor instead of throwing.
		const fx = await createFixture();
		const constrainedModel: Model = {
			...fx.model,
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.High, Effort.XHigh] },
		};
		fx.session.model = constrainedModel;
		fx.modelRegistry.find = vi.fn(() => constrainedModel);
		fx.modelRegistry.getAll = vi.fn(() => [constrainedModel]);

		const rolloutPath = path.join(fx.sessionDir, "thread-constrained.jsonl");
		const rolloutRows = [
			{ type: "session", id: "thread-constrained", cwd: fx.agentDir },
			{ type: "message", message: { role: "user", content: "summarize this rollout" } },
		];
		await fs.writeFile(rolloutPath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);

		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce({
				stopReason: "end_turn",
				content: [
					{
						type: "text",
						text: JSON.stringify({
							rollout_summary: "Rollout summary",
							rollout_slug: "thread-constrained",
							raw_memory: "Raw memory",
						}),
					},
				],
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
			} as any)
			.mockResolvedValueOnce({
				stopReason: "end_turn",
				content: [
					{
						type: "text",
						text: JSON.stringify({
							memory_md: "# Memory\n\nBody",
							memory_summary: "Summary",
							skills: [],
						}),
					},
				],
			} as any);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await settle(fx.whenSettled, "effort-clamp pipeline");
		expect((await fs.readFile(path.join(memoryRoot, "MEMORY.md"), "utf8")).trim()).toBe("# Memory\n\nBody");

		expect(spy).toHaveBeenCalledTimes(2);
		// stage1 requested `low`, phase2 requested `medium`; both must clamp up to the
		// model's floor (`high`) instead of being passed through and throwing.
		expect(spy.mock.calls[0]?.[2]?.reasoning).toBe(Effort.High);
		expect(spy.mock.calls[1]?.[2]?.reasoning).toBe(Effort.High);
	});

	test("phase2 sync prunes stale summaries and preserves raw memory ordering", async () => {
		const fx = await createFixture();
		vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "end_turn",
			content: [
				{
					type: "text",
					text: JSON.stringify({
						memory_md: "# Memory\n\nMerged",
						memory_summary: "Merged summary",
						skills: [{ name: "ops", content: "# Ops\nRunbook" }],
					}),
				},
			],
		} as any);

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(db, [
			{
				id: "thread-a",
				updatedAt: 100,
				rolloutPath: "/tmp/a.jsonl",
				cwd: fx.session.sessionManager.getCwd(),
				sourceKind: "cli",
			},
			{
				id: "thread-b",
				updatedAt: 200,
				rolloutPath: "/tmp/b.jsonl",
				cwd: fx.session.sessionManager.getCwd(),
				sourceKind: "cli",
			},
		]);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-a", 100, "raw-a", "summary-a", "alpha", 100);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-b", 200, "raw-b", "summary-b", "beta", 200);
		memoryStorage.enqueueGlobalWatermark(db, 200, fx.session.sessionManager.getCwd(), {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(path.join(memoryRoot, "rollout_summaries"), { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "rollout_summaries", "old.md"), "stale");

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await settle(fx.whenSettled, "phase2 sync/prune");
		const files = await fs.readdir(path.join(memoryRoot, "rollout_summaries"));
		expect(files.includes("old.md")).toBe(false);
		expect(files).toEqual(expect.arrayContaining(["thread-a-alpha.md", "thread-b-beta.md"]));
		const raw = await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8");
		expect(raw.indexOf("## thread-b")).toBeLessThan(raw.indexOf("## thread-a"));
	});

	test("phase2 empty-input cleanup removes consolidated files and skills dir", async () => {
		const fx = await createFixture();
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(path.join(memoryRoot, "skills", "legacy"), { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "MEMORY.md"), "legacy memory");
		await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), "legacy summary");
		await fs.writeFile(path.join(memoryRoot, "skills", "legacy", "SKILL.md"), "legacy skill");

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.enqueueGlobalWatermark(db, 300, fx.session.sessionManager.getCwd(), {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await settle(fx.whenSettled, "phase2 empty-input cleanup");
		expect(await Bun.file(path.join(memoryRoot, "MEMORY.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(memoryRoot, "memory_summary.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(memoryRoot, "skills")).exists()).toBe(false);
		expect((await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8")).trim()).toBe(
			"# Raw Memories\n\nNo raw memories yet.",
		);
	});
});

describe("buildMemoryToolDeveloperInstructions", () => {
	let savedXdgData: string | undefined;
	let savedXdgState: string | undefined;

	beforeEach(() => {
		savedXdgData = process.env.XDG_DATA_HOME;
		savedXdgState = process.env.XDG_STATE_HOME;
		process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
		process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreEnvValue("XDG_DATA_HOME", savedXdgData);
		restoreEnvValue("XDG_STATE_HOME", savedXdgState);
	});

	test("returns undefined for missing or empty summaries", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({ "memory.backend": "local" });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, settings.getCwd(), settings)).toBeUndefined();

		const memoryRoot = getMemoryRoot(agentDir, settings.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), "   \n\t\n");
		expect(await buildMemoryToolDeveloperInstructions(agentDir, settings.getCwd(), settings)).toBeUndefined();
	});

	test("renders learned lessons without summary guidance", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({ "memory.backend": "local" });
		const memoryRoot = getMemoryRoot(agentDir, settings.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "learned.md"), "- Check the project memory root.\n");

		const payload = await buildMemoryToolDeveloperInstructions(agentDir, settings.getCwd(), settings);
		expect(payload).toContain("Learned lessons");
		expect(payload).not.toContain("memory_summary.md");
	});

	test("renders payload with truncation for non-empty summary", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({
			"memory.backend": "local",
			"memories.summaryInjectionTokenLimit": 8,
		});
		const memoryRoot = getMemoryRoot(agentDir, settings.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(
			path.join(memoryRoot, "memory_summary.md"),
			`${"A".repeat(120)}\n${"B".repeat(120)}\n${"C".repeat(120)}`,
		);

		const payload = await buildMemoryToolDeveloperInstructions(agentDir, settings.getCwd(), settings);
		expect(payload).toBeDefined();
		expect(payload).toContain("memory://root/memory_summary.md");
		expect(payload).not.toContain(memoryRoot);
		expect(payload).toContain("...[truncated]...");
	});
});
