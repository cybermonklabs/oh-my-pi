import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { type AssistantMessage, Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryData,
	getMemoryRoot,
	startMemoryStartupTask,
} from "@oh-my-pi/pi-coding-agent/memories";
import * as memoryStorage from "@oh-my-pi/pi-coding-agent/memories/storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getAgentDbPath, logger, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import * as fileLocks from "@oh-my-pi/pi-utils/file-lock";
import { readLines } from "@oh-my-pi/pi-utils/stream";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { restoreEnvValue } from "./helpers/settings-test-state";

let sharedRoot: TempDir | undefined;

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

function createModelRegistry(model: Model) {
	return {
		find: vi.fn(() => model),
		getAll: vi.fn(() => [model]),
		getApiKey: vi.fn(async () => "test-api-key"),
		resolver: vi.fn(() => async () => "test-api-key"),
	};
}

async function createFixture(overrides?: Record<string, unknown>, fixtureDir?: string) {
	const agentDir = fixtureDir ?? (await makeTempDir("memories-runtime-agent"));
	const sessionDir = path.join(agentDir, "sessions");
	await fs.mkdir(sessionDir, { recursive: true });
	const sessionFile = path.join(sessionDir, "current-session.jsonl");
	await Bun.write(sessionFile, `${JSON.stringify({ type: "session", id: "current-thread", cwd: agentDir })}\n`);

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
	const settled = Promise.withResolvers<void>();
	const session = {
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionDir: () => sessionDir,
			getSessionId: () => "current-thread",
			getCwd: () => agentDir,
			getBranch: () => [],
			appendCustomEntry: () => "",
		},
		settings,
		model,
		modelRegistry,
		proposeHeadRefresh: vi.fn(async () => settled.resolve()),
	};
	const start = (taskDepth = 0) =>
		startMemoryStartupTask({
			session: session as unknown as AgentSession,
			settings,
			modelRegistry: modelRegistry as unknown as ModelRegistry,
			agentDir,
			taskDepth,
		});
	const rollout = (id: string) =>
		Bun.write(
			path.join(sessionDir, `${id}.jsonl`),
			[
				{ type: "session", id, cwd: agentDir },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n") + "\n",
		);
	const root = getMemoryRoot(agentDir, agentDir);
	return { agentDir, sessionDir, session, modelRegistry, model, start, rollout, root, whenSettled: settled.promise };
}

function answer(payload: object): AssistantMessage {
	return {
		stopReason: "end_turn",
		content: [{ type: "text", text: JSON.stringify(payload) }],
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
	} as unknown as AssistantMessage;
}

function readConsolidationClaim(agentDir: string) {
	const db = memoryStorage.openMemoryDb(getAgentDbPath(agentDir));
	try {
		return db
			.query<
				{ status: string; ownership_token: string | null; lease_until: number | null; last_error: string | null },
				[]
			>("SELECT status, ownership_token, lease_until, last_error FROM jobs WHERE kind = 'memory_consolidate_global'")
			.get();
	} finally {
		memoryStorage.closeMemoryDb(db);
	}
}

function pauseDirectoryRead(directory: string) {
	const reading = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const readdir = fs.readdir;
	vi.spyOn(fs, "readdir").mockImplementation((async (...args: unknown[]) => {
		const entries: unknown = await Reflect.apply(readdir, fs, args);
		if (args[0] === directory) {
			reading.resolve();
			await resume.promise;
		}
		return entries;
	}) as typeof fs.readdir);
	return { reading: reading.promise, resume: resume.resolve };
}

// Resolve any already-scheduled microtasks/macrotasks without a fixed wall delay.
const flushAsync = (): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, 0));

// Await the pipeline's completion signal (its final `proposeHeadRefresh`)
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
	sharedRoot = await TempDir.create(`memories-runtime-${Snowflake.next()}`);
});

afterAll(async () => {
	if (sharedRoot) {
		await Bun.sleep(0);
		await sharedRoot.remove();
	}
	sharedRoot = undefined;
});

let savedXdgData: string | undefined;
let savedXdgState: string | undefined;

beforeEach(() => {
	savedXdgData = process.env.XDG_DATA_HOME;
	savedXdgState = process.env.XDG_STATE_HOME;
	process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
	process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
});

afterEach(() => {
	vi.restoreAllMocks();
	restoreEnvValue("XDG_DATA_HOME", savedXdgData);
	restoreEnvValue("XDG_STATE_HOME", savedXdgState);
});

describe("memories runtime", () => {
	test.each([
		["legacy setting off", { "memories.enabled": false }, 0],
		["backend off overrides legacy enabled", { "memory.backend": "off", "memories.enabled": true }, 0],
		["subagent", {}, 1],
	] as const)("skips memory startup for %s", async (_name, settings, depth) => {
		const fx = await createFixture(settings);
		const open = vi.spyOn(memoryStorage, "openMemoryDb");
		fx.start(depth);
		expect(open).not.toHaveBeenCalled();
	});

	test("startup gating skips when DB is unavailable", async () => {
		const fx = await createFixture();
		vi.spyOn(memoryStorage, "openMemoryDb").mockImplementation(() => {
			throw new Error("db unavailable");
		});
		const stage1Spy = vi.spyOn(ai, "completeSimple");

		fx.start();

		await flushAsync();
		expect(stage1Spy).not.toHaveBeenCalled();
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
			await fx.rollout("thread-429");
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(() =>
					Response.json(
						{ error: { message: "rate limited", type: "rate_limit_error" } },
						{
							status: 429,
							headers: { "retry-after": "0" },
						},
					),
				),
			);

			fx.start();
			await settle(fx.whenSettled, "rate-limited memory extraction");

			expect(fetchSpy).toHaveBeenCalledTimes(3);
			expect(await Bun.file(path.join(getMemoryRoot(fx.agentDir, fx.agentDir), "raw_memories.md")).exists()).toBe(
				false,
			);
		});
	}

	test("logs each failed stage1 claim with the underlying reason", async () => {
		const fx = await createFixture({ "memories.maxRolloutsPerStartup": 4 });

		// Seed a thread whose rolloutPath does not exist on disk -> Bun.file().text()
		// throws ENOENT inside runStage1Job before the model is ever reached.
		const missingRollout = path.join(fx.sessionDir, "thread-missing.jsonl");
		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(db, [
			{
				id: "thread-missing",
				updatedAt: Math.floor(Date.now() / 1000),
				rolloutPath: missingRollout,
				cwd: fx.agentDir,
				sourceKind: "cli",
			},
		]);
		memoryStorage.closeMemoryDb(db);

		const completeSpy = vi.spyOn(ai, "completeSimple");
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

		fx.start();

		// Wait until the failure is recorded in the DB so we know phase1 finished.
		const start = Date.now();
		let lastError: string | null = null;
		while (Date.now() - start < 3000) {
			const probe = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
			const row = probe
				.prepare("SELECT last_error, status FROM jobs WHERE kind = 'memory_stage1' AND job_key = ?")
				.get("thread-missing") as { last_error?: string; status?: string } | undefined;
			memoryStorage.closeMemoryDb(probe);
			if (row?.status === "error" && row.last_error) {
				lastError = row.last_error;
				break;
			}
			await Bun.sleep(20);
		}

		expect(lastError).not.toBeNull();
		// The model was never invoked: this is a setup-time failure.
		expect(completeSpy).not.toHaveBeenCalled();

		// A logger.error call must surface the reason for this failed claim.
		const matching = errorSpy.mock.calls.find(call => {
			const ctx = call[1];
			if (!ctx || typeof ctx !== "object") return false;
			const record = ctx as Record<string, unknown>;
			const threadId = record.threadId;
			const reason = record.reason;
			return threadId === "thread-missing" && typeof reason === "string" && reason.length > 0;
		});
		expect(matching).toBeDefined();
	});

	test("runs both phases, clamps effort (#1480), and writes consolidated outputs", async () => {
		const fx = await createFixture();
		const model: Model = {
			...fx.model,
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.High, Effort.XHigh] },
		};
		fx.session.model = model;
		fx.modelRegistry.find = vi.fn(() => model);
		fx.modelRegistry.getAll = vi.fn(() => [model]);
		await fx.rollout("thread-a");
		const files = {
			"MEMORY.md": "# Memory\n\nConsolidated body",
			"memory_summary.md": "Consolidated summary",
			"skills/deploy-playbook/SKILL.md": "# Deploy\nUse blue/green.",
		};
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
			)
			.mockResolvedValueOnce(
				answer({
					memory_md: files["MEMORY.md"],
					memory_summary: files["memory_summary.md"],
					skills: [{ name: "deploy-playbook", content: files["skills/deploy-playbook/SKILL.md"] }],
				}),
			);
		fx.start();
		await settle(fx.whenSettled, "phase1->phase2 pipeline");
		for (const [file, expected] of Object.entries(files)) {
			expect((await Bun.file(path.join(fx.root, file)).text()).trim()).toBe(expected);
		}
		expect(readConsolidationClaim(fx.agentDir)?.status).toBe("done");
		expect(fx.session.proposeHeadRefresh).toHaveBeenCalledTimes(1);
		expect(complete.mock.calls.map(call => [call[2]?.reasoning, call[2]?.cacheRetention])).toEqual([
			[Effort.High, "none"],
			[Effort.High, "none"],
		]);
	});

	test.each([
		["a project clear discards consolidation still waiting for its model", "model"],
		["consolidation respects its claim when the project must clear during disk writes", "disk"],
		["consolidation completes after renewing its lease under the same ownership token", "heartbeat"],
	] as const)("%s", async (_name, outcome) => {
		const fx = await createFixture();
		await fx.rollout("thread-a");
		const consolidating = Promise.withResolvers<void>();
		const respond = Promise.withResolvers<void>();
		const firstSkillDir = path.join(fx.root, "skills", "first-skill");
		const diskRead = outcome === "disk" ? pauseDirectoryRead(firstSkillDir) : undefined;
		const skills = [{ name: "deploy-playbook", content: "# Deploy\nUse blue/green." }];
		if (diskRead) skills.unshift({ name: "first-skill", content: "# First skill" });
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
			)
			.mockImplementationOnce(async () => {
				consolidating.resolve();
				await respond.promise;
				return answer({
					memory_md: "# Memory\n\nConsolidated body",
					memory_summary: "Consolidated summary",
					skills,
				});
			});
		const body = Bun.file(path.join(fx.root, "MEMORY.md"));
		const summary = Bun.file(path.join(fx.root, "memory_summary.md"));
		const skill = Bun.file(path.join(fx.root, "skills", "deploy-playbook", "SKILL.md"));

		fx.start();
		try {
			await settle(consolidating.promise, "the consolidation model call");
			const claim = readConsolidationClaim(fx.agentDir);
			expect(claim?.status).toBe("running");
			if (outcome === "heartbeat") {
				const heartbeatRenewed = Promise.withResolvers<void>();
				const heartbeat = memoryStorage.heartbeatGlobalJob;
				vi.spyOn(memoryStorage, "heartbeatGlobalJob").mockImplementation((db, params) => {
					const renewed = heartbeat(db, params);
					if (renewed) heartbeatRenewed.resolve();
					return renewed;
				});
				await settle(heartbeatRenewed.promise, "the consolidation lease renewal");
				const renewed = readConsolidationClaim(fx.agentDir);
				expect(renewed?.ownership_token).toBe(claim?.ownership_token);
				expect(renewed?.lease_until ?? 0).toBeGreaterThan(claim?.lease_until ?? 0);
			} else {
				if (diskRead) {
					respond.resolve();
					await settle(diskRead.reading, "the first skill write");
					expect(await Bun.file(path.join(firstSkillDir, "SKILL.md")).exists()).toBe(true);
					expect(await skill.exists()).toBe(false);
				}
				await clearMemoryData(fx.agentDir, fx.agentDir);
				expect(readConsolidationClaim(fx.agentDir)).toBeNull();
				expect(await body.exists()).toBe(false);
				expect(await summary.exists()).toBe(false);
			}
		} finally {
			respond.resolve();
			diskRead?.resume();
			await settle(fx.whenSettled, "consolidation to settle");
		}
		expect({
			status: readConsolidationClaim(fx.agentDir)?.status ?? null,
			body: await body.exists(),
			summary: await summary.exists(),
			skill: await skill.exists(),
		}).toEqual(
			outcome === "heartbeat"
				? { status: "done", body: true, summary: true, skill: true }
				: { status: null, body: false, summary: false, skill: false },
		);
	});

	test("a project clear discards raw memories waiting to be written", async () => {
		const fx = await createFixture();
		await fx.rollout("thread-a");
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Cleared fact" }),
			)
			.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "Summary", skills: [] }));
		const raw = Bun.file(path.join(fx.root, "raw_memories.md"));
		const { reading, resume } = pauseDirectoryRead(path.join(fx.root, "rollout_summaries"));

		fx.start();
		try {
			await settle(reading, "the rollout summaries before the raw memories write");
			expect(readConsolidationClaim(fx.agentDir)?.status).toBe("running");
			expect(await raw.exists()).toBe(false);
			await clearMemoryData(fx.agentDir, fx.agentDir);
			expect(readConsolidationClaim(fx.agentDir)).toBeNull();
			await expect(fs.stat(fx.root)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			resume();
			await settle(fx.whenSettled, "phase2 after the project clear");
		}
		expect(await raw.exists()).toBe(false);
		expect(readConsolidationClaim(fx.agentDir)).toBeNull();
		await expect(fs.stat(fx.root)).rejects.toMatchObject({ code: "ENOENT" });
	});

	test("a clear waits for locked directory creation and removes the directory", async () => {
		const fx = await createFixture();
		await fx.rollout("thread-a");
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
			)
			.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "Summary", skills: [] }));
		const summaries = path.join(fx.root, "rollout_summaries");
		const creating = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let created = false;
		const mkdir = fs.mkdir;
		vi.spyOn(fs, "mkdir").mockImplementation((async (...args: unknown[]) => {
			if (args[0] !== summaries) return Reflect.apply(mkdir, fs, args);
			creating.resolve();
			await resume.promise;
			const result: unknown = await Reflect.apply(mkdir, fs, args);
			created = fsSync.existsSync(summaries);
			return result;
		}) as typeof fs.mkdir);
		const clearStarted = Promise.withResolvers<"lock" | "database">();
		let clearing = false;
		const acquire = fileLocks.acquireFileLock;
		vi.spyOn(fileLocks, "acquireFileLock").mockImplementation((file, options) => {
			if (clearing && file === fx.root && fileLocks.isFileLockHeld(file)) clearStarted.resolve("lock");
			return acquire(file, options);
		});
		const clearRows = memoryStorage.clearMemoryData;
		vi.spyOn(memoryStorage, "clearMemoryData").mockImplementation((db, cwd) => {
			clearRows(db, cwd);
			clearStarted.resolve("database");
		});

		fx.start();
		let beforeRelease: { first: string; status: string | null } | undefined;
		let clear: Promise<void> | undefined;
		try {
			await settle(creating.promise, "the rollout summaries directory creation");
			clearing = true;
			clear = clearMemoryData(fx.agentDir, fx.agentDir);
			beforeRelease = {
				first: await clearStarted.promise,
				status: readConsolidationClaim(fx.agentDir)?.status ?? null,
			};
		} finally {
			resume.resolve();
			await clear;
			await settle(fx.whenSettled, "phase2 after the directory creation");
		}
		expect({ beforeRelease, created }).toEqual({
			beforeRelease: { first: "lock", status: "running" },
			created: true,
		});
		expect(readConsolidationClaim(fx.agentDir)).toBeNull();
		await expect(fs.stat(fx.root)).rejects.toMatchObject({ code: "ENOENT" });
	});

	test.each(["a user rename", "a replacement consolidation"] as const)(
		"%s survives an older summary write that resumes after a clear",
		async replacement => {
			const fx = await createFixture();
			const next =
				replacement === "a replacement consolidation" ? await createFixture(undefined, fx.agentDir) : undefined;
			await fx.rollout("thread-a");
			const summary = path.join(fx.root, "memory_summary.md");
			const expected = next ? "Fresh summary\n" : "User summary\n";
			const rollout = answer({
				rollout_summary: "Rollout summary",
				rollout_slug: "alpha",
				raw_memory: "Raw memory",
			});
			vi.spyOn(ai, "completeSimple")
				.mockResolvedValueOnce(rollout)
				.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "Old summary", skills: [] }))
				.mockResolvedValueOnce(rollout)
				.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "Fresh summary", skills: [] }));

			let published = false;
			const publishSummary = async () => {
				if (next) {
					next.start();
					await next.whenSettled;
				} else {
					const source = path.join(fx.agentDir, "user-summary.md");
					await Bun.write(source, expected);
					await fs.mkdir(fx.root, { recursive: true });
					await fs.rename(source, summary);
				}
				published = (await Bun.file(summary).text()) === expected;
			};
			const clear = async () => {
				await clearMemoryData(fx.agentDir, fx.agentDir);
				expect(readConsolidationClaim(fx.agentDir)).toBeNull();
				await expect(fs.stat(fx.root)).rejects.toMatchObject({ code: "ENOENT" });
			};

			let opening = true;
			const open = fs.open;
			vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
				if (!opening || file !== summary || typeof flags !== "number" || !(flags & fsSync.constants.O_CREAT)) {
					return open(file, flags, mode);
				}
				opening = false;
				if (!fileLocks.isFileLockHeld(fx.root)) {
					// The old create was queued before the clear. Give it a parent so it can finish after the clear.
					await clear();
					await fs.mkdir(fx.root, { recursive: true });
					return open(file, flags, mode);
				}
				const handle = await open(file, flags, mode);
				const write = handle.writeFile.bind(handle);
				vi.spyOn(handle, "writeFile").mockImplementationOnce(async (data, options) => {
					await clear();
					await publishSummary();
					await write(data, options);
				});
				return handle;
			});
			const rm = fs.rm;
			vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
				// The old removal has checked the path and claim by the time it reaches this call.
				if (file === summary && !published) await publishSummary();
				await rm(file, options);
			});

			fx.start();
			await fx.whenSettled;
			expect({
				published,
				status: readConsolidationClaim(fx.agentDir)?.status ?? null,
				summary: await fs.readFile(summary, "utf8").catch((error: NodeJS.ErrnoException) => error.code),
			}).toEqual({ published: true, status: next ? "done" : null, summary: expected });
		},
	);

	test("a newer skill survives an older consolidation's pending cleanup", async () => {
		const fx = await createFixture();
		const next = await createFixture(undefined, fx.agentDir);
		await fx.rollout("thread-a");
		const skillDir = path.join(fx.root, "skills", "shared-skill");
		const skill = path.join(skillDir, "SKILL.md");
		await Bun.write(skill, "Stale skill\n");
		const rollout = answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" });
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(rollout)
			.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "Old summary", skills: [] }))
			.mockResolvedValueOnce(rollout)
			.mockResolvedValueOnce(
				answer({
					memory_md: "# Memory",
					memory_summary: "Fresh summary",
					skills: [{ name: "shared-skill", content: "Fresh skill" }],
				}),
			);
		const removing = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const rm = fs.rm;
		vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
			if (file === skillDir) {
				removing.resolve();
				await resume.promise;
			}
			await rm(file, options);
		});

		fx.start();
		try {
			await settle(removing.promise, "the pending stale skill removal");
			const locked = fileLocks.isFileLockHeld(fx.root);
			const clear = clearMemoryData(fx.agentDir, fx.agentDir);
			// A locked removal must finish before the clear. An unlocked removal can race the fresh write.
			if (locked) resume.resolve();
			await clear;
			if (locked) await fx.whenSettled;
			next.start();
			await next.whenSettled;
			expect(readConsolidationClaim(fx.agentDir)?.status).toBe("done");
			expect(await Bun.file(skill).text()).toBe("Fresh skill\n");
		} finally {
			resume.resolve();
			await fx.whenSettled;
		}
		expect({
			status: readConsolidationClaim(fx.agentDir)?.status,
			skill: await fs.readFile(skill, "utf8").catch((error: NodeJS.ErrnoException) => error.code),
		}).toEqual({ status: "done", skill: "Fresh skill\n" });
	});

	test.skipIf(process.platform === "win32")(
		"writes MEMORY.md to a named pipe with a reader and completes consolidation",
		async () => {
			const fx = await createFixture();
			await fx.rollout("thread-a");
			const fifo = path.join(fx.agentDir, "body.fifo");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			await fs.mkdir(fx.root, { recursive: true });
			await fs.symlink(fifo, path.join(fx.root, "MEMORY.md"));
			vi.spyOn(ai, "completeSimple")
				.mockResolvedValueOnce(
					answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
				)
				.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "Summary", skills: [] }));

			const reader = await fs.open(fifo, fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK);
			try {
				fx.start();
				await fx.whenSettled;
				const buffer = Buffer.alloc(1024);
				const { bytesRead } = await reader.read(buffer, 0, buffer.length, null);
				const claim = readConsolidationClaim(fx.agentDir);
				expect({
					body: buffer.toString("utf8", 0, bytesRead),
					status: claim?.status,
					error: claim?.last_error,
				}).toEqual({ body: "# Memory\n", status: "done", error: null });
			} finally {
				await reader.close();
			}
		},
	);

	function beforeSummaryWrite(
		summary: string,
		beforeSync: (write: (text: string) => void) => void,
		beforeAsync: (write: (text: string) => Promise<void>) => Promise<void>,
	) {
		let summaryFd: number | undefined;
		const openSync = fsSync.openSync;
		vi.spyOn(fsSync, "openSync").mockImplementation((...args) => {
			const fd = openSync(...args);
			if (args[0] === summary) summaryFd = fd;
			return fd;
		});
		const writeFileSync = fsSync.writeFileSync;
		vi.spyOn(fsSync, "writeFileSync").mockImplementation((...args) => {
			const [fd] = args;
			if (typeof fd === "number" && fd === summaryFd) beforeSync(text => writeFileSync(fd, text));
			writeFileSync(...args);
		});
		const open = fs.open;
		vi.spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await open(...args);
			if (args[0] === summary) {
				const writeFile = handle.writeFile.bind(handle);
				vi.spyOn(handle, "writeFile").mockImplementation(async (...writeArgs) => {
					await beforeAsync(text => writeFile(text));
					await writeFile(...writeArgs);
				});
			}
			return handle;
		});
	}

	test.skipIf(process.platform === "win32")("consolidation updates the target of a symlinked summary", async () => {
		const fx = await createFixture();
		await fx.rollout("thread-a");
		const target = path.join(fx.agentDir, "linked-summary.md");
		const summary = path.join(fx.root, "memory_summary.md");
		await Bun.write(target, "Previous summary\n");
		await fs.mkdir(fx.root, { recursive: true });
		await fs.symlink(target, summary);
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
			)
			.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "New summary", skills: [] }));

		fx.start();
		await settle(fx.whenSettled, "consolidation with a symlinked summary");
		expect({
			status: readConsolidationClaim(fx.agentDir)?.status,
			isSymlink: (await fs.lstat(summary)).isSymbolicLink(),
			targetText: await Bun.file(target).text(),
		}).toEqual({ status: "done", isSymlink: true, targetText: "New summary\n" });
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"consolidation leaves a read-only summary intact",
		async () => {
			const fx = await createFixture();
			await fx.rollout("thread-a");
			const summary = path.join(fx.root, "memory_summary.md");
			await Bun.write(summary, "Previous summary\n");
			await fs.chmod(summary, 0o444);
			vi.spyOn(ai, "completeSimple")
				.mockResolvedValueOnce(
					answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
				)
				.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "New summary", skills: [] }));

			fx.start();
			await settle(fx.whenSettled, "consolidation with a read-only summary");
			const claim = readConsolidationClaim(fx.agentDir);
			expect(claim?.status).toBe("error");
			expect(claim?.last_error).toContain("EACCES");
			expect(await Bun.file(summary).text()).toBe("Previous summary\n");
			expect((await fs.stat(summary)).mode & 0o777).toBe(0o444);
		},
	);

	test.each([
		["ENOSPC", "", "Previous summary\n"],
		["EFBIG", "New", "Newvious summary\n"],
	] as const)("consolidation retains unwritten bytes on %s", async (code, prefix, expected) => {
		const fx = await createFixture();
		await fx.rollout("thread-a");
		const summary = path.join(fx.root, "memory_summary.md");
		await Bun.write(summary, "Previous summary\n");
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
			)
			.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "New summary", skills: [] }));
		const error = Object.assign(new Error(code), { code });
		beforeSummaryWrite(
			summary,
			write => {
				if (prefix) write(prefix);
				throw error;
			},
			async write => {
				if (prefix) await write(prefix);
				throw error;
			},
		);

		fx.start();
		await settle(fx.whenSettled, "a failed summary write");
		expect(readConsolidationClaim(fx.agentDir)?.last_error).toContain(code);
		expect(await Bun.file(summary).text()).toBe(expected);
	});

	test.skipIf(process.platform === "win32")("consolidation creates files without world-write permission", async () => {
		const fx = await createFixture();
		await fx.rollout("thread-a");
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
			)
			.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "New summary", skills: [] }));
		const previousMask = process.umask(0);
		try {
			fx.start();
			await settle(fx.whenSettled, "consolidation with a permissive umask");
		} finally {
			process.umask(previousMask);
		}
		expect(readConsolidationClaim(fx.agentDir)?.status).toBe("done");
		expect((await fs.stat(path.join(fx.root, "memory_summary.md"))).mode & 0o777).toBe(0o664);
	});

	test.skipIf(process.platform === "win32")(
		"a project clear completes during a slow ordinary write",
		async () => {
			const testName = "a project clear completes during a slow ordinary write";
			const writerDir = process.env.OMP_TEST_PHASE2_SLOW_WRITER;
			if (writerDir) {
				const fx = await createFixture(undefined, writerDir);
				await fx.rollout("thread-a");
				const summary = path.join(fx.root, "memory_summary.md");
				await Bun.write(summary, "Previous summary\n");
				vi.spyOn(ai, "completeSimple")
					.mockResolvedValueOnce(
						answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
					)
					.mockResolvedValueOnce(
						answer({ memory_md: "# Memory", memory_summary: "x".repeat(48 * 1024), skills: [] }),
					);
				beforeSummaryWrite(
					summary,
					() => {
						fsSync.writeSync(1, `phase2-writing ${fx.agentDir}\n`);
						fsSync.readSync(0, new Uint8Array(1));
					},
					async () => {
						fsSync.writeSync(1, `phase2-writing ${fx.agentDir}\n`);
						const input = Bun.stdin.stream().getReader();
						try {
							expect((await input.read()).done).toBe(false);
						} finally {
							input.releaseLock();
						}
					},
				);
				fx.start();
				await settle(fx.whenSettled, "the slow consolidation write");
				return;
			}

			const agentDir = await makeTempDir("slow-writer");
			const child = Bun.spawn([process.execPath, "test", import.meta.path, "-t", testName], {
				cwd: path.dirname(import.meta.dir),
				env: { ...process.env, OMP_TEST_PHASE2_SLOW_WRITER: agentDir, TMPDIR: agentDir },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
				timeout: 15_000,
				killSignal: "SIGKILL",
			});
			const messages = readLines(child.stdout);
			try {
				const decoder = new TextDecoder();
				let writing = false;
				for (let message = await messages.next(); !message.done; message = await messages.next()) {
					const line = decoder.decode(message.value).trimEnd();
					if (line === `phase2-writing ${agentDir}`) {
						writing = true;
						break;
					}
				}
				expect(writing).toBe(true);
				expect(readConsolidationClaim(agentDir)?.status).toBe("running");
				await clearMemoryData(agentDir, agentDir);
				expect(readConsolidationClaim(agentDir)).toBeNull();
				await expect(fs.stat(getMemoryRoot(agentDir, agentDir))).rejects.toMatchObject({ code: "ENOENT" });
				child.stdin.write("x");
				child.stdin.end();
				expect(await child.exited).toBe(0);
				expect(readConsolidationClaim(agentDir)).toBeNull();
				await expect(fs.stat(getMemoryRoot(agentDir, agentDir))).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				child.kill("SIGKILL");
				await child.exited;
				await messages.return(undefined);
			}
		},
		20_000,
	);

	const fifoTest = "a project clear succeeds after a readerless pipe rejects the open";
	test.skipIf(process.platform === "win32")(
		fifoTest,
		async () => {
			const writerDir = process.env.OMP_TEST_PHASE2_FIFO_WRITER;
			if (writerDir) {
				const fx = await createFixture(undefined, writerDir);
				await fx.rollout("thread-a");
				const target = path.join(fx.agentDir, "body.fifo");
				const body = path.join(fx.root, "MEMORY.md");
				expect(Bun.spawnSync(["mkfifo", target]).exitCode).toBe(0);
				await fs.mkdir(fx.root, { recursive: true });
				await fs.symlink(target, body);
				vi.spyOn(ai, "completeSimple")
					.mockResolvedValueOnce(
						answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
					)
					.mockResolvedValueOnce(answer({ memory_md: "# Memory", memory_summary: "New summary", skills: [] }));

				// Report the destination open result before allowing the child to leave the filesystem step.
				let held = false;
				const report = (error: unknown) => {
					held = true;
					const outcome = error === undefined ? "ok" : (error as NodeJS.ErrnoException).code;
					fsSync.writeSync(1, `phase2-opened ${outcome}\n`);
				};
				const holdSync = (error?: unknown) => {
					if (held) return;
					report(error);
					fsSync.readSync(0, new Uint8Array(1));
				};
				const holdAsync = async (error?: unknown) => {
					if (held) return;
					report(error);
					const input = Bun.stdin.stream().getReader();
					try {
						expect((await input.read()).done).toBe(false);
					} finally {
						input.releaseLock();
					}
				};
				const writeFileSync = fsSync.writeFileSync;
				vi.spyOn(fsSync, "writeFileSync").mockImplementation((...args) => {
					if (args[0] !== body) return writeFileSync(...args);
					try {
						writeFileSync(...args);
					} catch (error) {
						holdSync(error);
						throw error;
					}
					holdSync();
				});
				const openSync = fsSync.openSync;
				vi.spyOn(fsSync, "openSync").mockImplementation((...args) => {
					if (args[0] !== body) return openSync(...args);
					let fd: number;
					try {
						fd = openSync(...args);
					} catch (error) {
						holdSync(error);
						throw error;
					}
					holdSync();
					return fd;
				});
				const open = fs.open;
				vi.spyOn(fs, "open").mockImplementation(async (...args) => {
					if (args[0] !== body) return open(...args);
					let handle: fs.FileHandle;
					try {
						handle = await open(...args);
					} catch (error) {
						await holdAsync(error);
						throw error;
					}
					await holdAsync();
					return handle;
				});
				fx.start();
				await settle(fx.whenSettled, "consolidation with a named-pipe body");
				return;
			}

			const agentDir = await makeTempDir("fifo-writer");
			const child = Bun.spawn([process.execPath, "test", import.meta.path, "-t", fifoTest], {
				cwd: path.dirname(import.meta.dir),
				env: { ...process.env, OMP_TEST_PHASE2_FIFO_WRITER: agentDir, TMPDIR: agentDir },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
				timeout: 15_000,
				killSignal: "SIGKILL",
			});
			const messages = readLines(child.stdout);
			try {
				const decoder = new TextDecoder();
				let opened: string | undefined;
				for (let message = await messages.next(); !message.done; message = await messages.next()) {
					const line = decoder.decode(message.value).trimEnd();
					if (line.startsWith("phase2-opened ")) {
						opened = line.slice("phase2-opened ".length);
						break;
					}
				}
				expect(opened).toBe("ENXIO");
				expect(readConsolidationClaim(agentDir)?.status).toBe("running");
				child.stdin.write("x");
				child.stdin.end();
				await clearMemoryData(agentDir, agentDir);
				expect(readConsolidationClaim(agentDir)).toBeNull();
				await expect(fs.stat(getMemoryRoot(agentDir, agentDir))).rejects.toMatchObject({ code: "ENOENT" });
				expect(await child.exited).toBe(0);
				expect(readConsolidationClaim(agentDir)).toBeNull();
				await expect(fs.stat(getMemoryRoot(agentDir, agentDir))).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				child.kill("SIGKILL");
				await child.exited;
				await messages.return(undefined);
			}
		},
		20_000,
	);

	test("phase2 sync prunes stale summaries and preserves raw memory ordering", async () => {
		const fx = await createFixture();
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			answer({
				memory_md: "# Memory\n\nMerged",
				memory_summary: "Merged summary",
				skills: [{ name: "ops", content: "# Ops\nRunbook" }],
			}),
		);

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(db, [
			{
				id: "thread-a",
				updatedAt: 100,
				rolloutPath: "/tmp/a.jsonl",
				cwd: fx.agentDir,
				sourceKind: "cli",
			},
			{
				id: "thread-b",
				updatedAt: 200,
				rolloutPath: "/tmp/b.jsonl",
				cwd: fx.agentDir,
				sourceKind: "cli",
			},
		]);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-a", 100, "raw-a", "summary-a", "alpha", 100);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-b", 200, "raw-b", "summary-b", "beta", 200);
		memoryStorage.enqueueGlobalWatermark(db, 200, fx.agentDir, {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		const memoryRoot = fx.root;
		await fs.mkdir(path.join(memoryRoot, "rollout_summaries"), { recursive: true });
		await Bun.write(path.join(memoryRoot, "rollout_summaries", "old.md"), "stale");

		fx.start();

		await settle(fx.whenSettled, "phase2 sync/prune");
		const files = await fs.readdir(path.join(memoryRoot, "rollout_summaries"));
		expect(files.includes("old.md")).toBe(false);
		expect(files).toEqual(expect.arrayContaining(["thread-a-alpha.md", "thread-b-beta.md"]));
		const raw = await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8");
		expect(raw.indexOf("## thread-b")).toBeLessThan(raw.indexOf("## thread-a"));
	});

	test("phase2 input drops the oldest raw memories as whole entries when over budget", async () => {
		const fx = await createFixture();
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(answer({ memory_md: "# Memory\n\nMerged", memory_summary: "Merged summary", skills: [] }));
		// Three ~30k-char entries overflow the ~80k-char phase 2 raw-memory budget.
		const entries = [
			["thread-old", 100],
			["thread-mid", 200],
			["thread-new", 300],
		] as const;
		const rawMemory = (id: string) => `BEGIN-${id}\n${"x".repeat(30_000)}\nEND-${id}`;
		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(
			db,
			entries.map(([id, updatedAt]) => ({
				id,
				updatedAt,
				rolloutPath: `/tmp/${id}.jsonl`,
				cwd: fx.agentDir,
				sourceKind: "cli",
			})),
		);
		for (const [id, updatedAt] of entries) {
			db.prepare(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
			).run(id, updatedAt, rawMemory(id), `summary-${id}`, null, updatedAt);
		}
		memoryStorage.enqueueGlobalWatermark(db, 300, fx.agentDir, { forceDirtyWhenNotAdvanced: true });
		memoryStorage.closeMemoryDb(db);

		fx.start();
		await settle(fx.whenSettled, "phase2 bounded raw memories");

		const content = complete.mock.calls[0]?.[1].messages[0]?.content;
		const input = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
		expect(input).toContain(rawMemory("thread-new"));
		expect(input).toContain(rawMemory("thread-mid"));
		expect(input).not.toContain("BEGIN-thread-old");
		expect(input).not.toContain("END-thread-old");
		// The on-disk corpus stays complete; only the model input is bounded.
		expect(await Bun.file(path.join(fx.root, "raw_memories.md")).text()).toContain("END-thread-old");
	});

	test("phase2 empty-input cleanup removes consolidated files and skills dir", async () => {
		const fx = await createFixture();
		const memoryRoot = fx.root;
		await fs.mkdir(path.join(memoryRoot, "skills", "legacy"), { recursive: true });
		await Bun.write(path.join(memoryRoot, "MEMORY.md"), "legacy memory");
		await Bun.write(path.join(memoryRoot, "memory_summary.md"), "legacy summary");
		await Bun.write(path.join(memoryRoot, "skills", "legacy", "SKILL.md"), "legacy skill");

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.enqueueGlobalWatermark(db, 300, fx.agentDir, {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		fx.start();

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
	async function instructions(overrides = {}) {
		const agentDir = await makeTempDir("memory-instructions");
		const settings = Settings.isolated({ "memory.backend": "local", ...overrides });
		const cwd = settings.getCwd();
		const root = getMemoryRoot(agentDir, cwd);
		return {
			root,
			write: (file: string, text: string) => Bun.write(path.join(root, file), text),
			build: () => buildMemoryToolDeveloperInstructions(agentDir, cwd, settings),
		};
	}

	test("returns undefined for missing or whitespace-only summaries", async () => {
		const { write, build } = await instructions();
		expect(await build()).toBeUndefined();
		await write("memory_summary.md", "  \n\t");
		expect(await build()).toBeUndefined();
	});

	test("renders learned lessons without summary guidance", async () => {
		const { write, build } = await instructions();
		await write("learned.md", "- Check the project memory root.\n");
		const payload = await build();
		expect(payload).toContain("Check the project memory root.");
		expect(payload).not.toContain("memory_summary.md");
	});

	test("renders truncation guidance with the portable memory URL", async () => {
		const { root, write, build } = await instructions({ "memories.summaryInjectionTokenLimit": 8 });
		await write("memory_summary.md", `${"A".repeat(120)}\n${"B".repeat(120)}\n${"C".repeat(120)}`);
		const payload = await build();
		expect(payload).toContain("memory://root/memory_summary.md");
		expect(payload).not.toContain(root);
		expect(payload).toContain("...[truncated]...");
	});
});
