import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { pythonBackend } from "@oh-my-pi/pi-coding-agent/eval";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { isRecord, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

describe("AsyncJobManager ownership across concurrent top-level sessions", () => {
	const tempDirs: string[] = [];
	// Building a ModelRegistry per session is the dominant cost here: createAgentSession
	// otherwise runs discoverAuthStorage (a fresh AuthStorage DB create+reload) and a
	// background online model refresh for every spawn (~450ms each). Manager
	// ownership is independent of model resolution, so we share a network-free registry.
	let sharedTempDir: string;
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sdk-async-singleton-shared-"));
		sharedAuthStorage = await AuthStorage.create(path.join(sharedTempDir, "auth.db"));
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedTempDir, "models.yml"));
	});

	afterAll(() => {
		sharedAuthStorage.close();
		removeSyncWithRetries(sharedTempDir);
	});

	afterEach(async () => {
		for (const tempDir of tempDirs.splice(0)) {
			removeSyncWithRetries(tempDir);
		}
		AsyncJobManager.resetForTests();
	});

	async function spawnTopLevelSession(extraSettings?: Record<string, unknown>, extensions: ExtensionFactory[] = []) {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-async-singleton-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, `project-${Snowflake.next()}`);
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings: Settings.isolated({ "bash.autoBackground.enabled": true, ...extraSettings }),
			disableExtensionDiscovery: true,
			extensions,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			modelRegistry: sharedModelRegistry,
		});
		return session;
	}

	/** A subagent under `root`, started as the task executor starts one: it uses the root's job manager. */
	async function spawnSubagent(root: AgentSession, settings?: Record<string, unknown>) {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-async-subagent-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			cwd,
			agentDir: path.join(tempDir, "agent"),
			settings: Settings.isolated(settings),
			parentTaskPrefix: "0-Sub",
			taskDepth: 1,
			agentId: "0-Sub",
			asyncJobManager: root.asyncJobManager,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			modelRegistry: sharedModelRegistry,
		});
		return session;
	}

	/** Registers `count` background jobs owned by `session`'s agent that run until `release` settles. */
	function registerHeldJobs(session: AgentSession, ownerId: string, count: number, release: Promise<void>): string[] {
		const manager = session.asyncJobManager!;
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			ids.push(
				manager.register(
					"bash",
					`sleep 300 (${ownerId} ${i})`,
					async () => {
						await release;
						return "done";
					},
					{ ownerId },
				),
			);
		}
		return ids;
	}

	it("runs 101 background jobs between a root session with async.maxJobs 0 and a subagent under it", async () => {
		const root = await spawnTopLevelSession({ "async.maxJobs": 0 });
		const subagent = await spawnSubagent(root);
		const release = Promise.withResolvers<void>();
		try {
			expect(subagent.asyncJobManager).toBe(root.asyncJobManager!);
			const ids = [
				...registerHeldJobs(root, "Main", 50, release.promise),
				...registerHeldJobs(subagent, "0-Sub", 51, release.promise),
			];
			expect(root.asyncJobManager!.getRunningJobs().map(job => job.id)).toEqual(ids);
		} finally {
			release.resolve();
			await root.asyncJobManager!.waitForAll();
			await subagent.dispose();
			await root.dispose();
		}
	}, 60000);

	it("lets a root session's async.maxJobs above 100 cap it and its subagent", async () => {
		const root = await spawnTopLevelSession({ "async.maxJobs": 101 });
		const subagent = await spawnSubagent(root);
		const release = Promise.withResolvers<void>();
		try {
			registerHeldJobs(root, "Main", 50, release.promise);
			registerHeldJobs(subagent, "0-Sub", 51, release.promise);
			expect(root.asyncJobManager!.getRunningJobs()).toHaveLength(101);
			expect(() => registerHeldJobs(subagent, "0-Sub", 1, release.promise)).toThrow(
				"Background job limit reached (101)",
			);
		} finally {
			release.resolve();
			await root.asyncJobManager!.waitForAll();
			await subagent.dispose();
			await root.dispose();
		}
	}, 60000);

	it("still refuses the 101st background job of a root session and its subagent at the async.maxJobs default", async () => {
		const root = await spawnTopLevelSession();
		const subagent = await spawnSubagent(root);
		const release = Promise.withResolvers<void>();
		try {
			registerHeldJobs(root, "Main", 50, release.promise);
			registerHeldJobs(subagent, "0-Sub", 50, release.promise);
			expect(() => registerHeldJobs(subagent, "0-Sub", 1, release.promise)).toThrow(
				"Background job limit reached (100)",
			);
			expect(root.asyncJobManager!.getRunningJobs()).toHaveLength(100);
		} finally {
			release.resolve();
			await root.asyncJobManager!.waitForAll();
			await subagent.dispose();
			await root.dispose();
		}
	}, 60000);

	it("does not cancel the primary session's running jobs when a secondary session disposes", async () => {
		const primary = await spawnTopLevelSession();
		try {
			const primaryManager = AsyncJobManager.instance();
			expect(primaryManager).toBeDefined();

			// Secondary disposal must not cancel jobs registered by the primary (issue #1923).
			const release = Promise.withResolvers<string>();
			const jobId = primaryManager!.register(
				"bash",
				"sleep",
				async ({ signal }) => {
					const aborted = Promise.withResolvers<void>();
					signal.addEventListener("abort", () => aborted.resolve(), { once: true });
					await Promise.race([release.promise, aborted.promise]);
					return signal.aborted ? "aborted" : "completed";
				},
				{ ownerId: "Main" },
			);
			expect(primary.getAsyncJobSnapshot()?.running.some(job => job.id === jobId)).toBe(true);

			const secondary = await spawnTopLevelSession();
			try {
				expect(secondary.getAsyncJobSnapshot()?.running.some(job => job.id === jobId)).toBe(false);
			} finally {
				await secondary.dispose();
			}

			const job = primaryManager!.getJob(jobId);
			expect(job?.status).toBe("running");

			release.resolve("done");
			await primaryManager!.waitForAll();
		} finally {
			await primary.dispose();
		}
	}, 60000);

	it("exposes the owning session's jobs through a production extension context", async () => {
		let observedSnapshot: AsyncJobSnapshot | null | undefined;
		const snapshotExtension: ExtensionFactory = pi => {
			pi.registerTool({
				name: "capture_async_job_snapshot",
				label: "Capture async job snapshot",
				description: "Capture the session-owned async job snapshot for this test.",
				parameters: type({}),
				approval: "read",
				async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
					observedSnapshot = ctx.getAsyncJobSnapshot();
					return { content: [{ type: "text", text: "captured" }] };
				},
			});
		};
		const session = await spawnTopLevelSession(undefined, [snapshotExtension]);
		const manager = AsyncJobManager.instance();
		expect(manager).toBeDefined();
		const release = Promise.withResolvers<string>();
		const jobId = manager!.register("bash", "extension snapshot test", async () => release.promise, {
			ownerId: "Main",
		});

		try {
			const snapshotTool = session.getToolByName("capture_async_job_snapshot");
			expect(snapshotTool).toBeDefined();
			await snapshotTool!.execute("call-snapshot", {});

			expect(observedSnapshot?.running.some(job => job.id === jobId)).toBe(true);
		} finally {
			release.resolve("done");
			await manager!.waitForAll();
			await session.dispose();
		}
	}, 60000);

	async function startPromotionSession(settings?: Record<string, unknown>) {
		const context = Promise.withResolvers<ExtensionContext>();
		const capture: ExtensionFactory = pi =>
			pi.registerTool({
				name: "capture_promotion_context",
				label: "Capture promotion context",
				description: "Capture an extension context.",
				parameters: type({}),
				approval: "read",
				async execute(_id, _params, _signal, _onUpdate, ctx) {
					context.resolve(ctx);
					return { content: [] };
				},
			});
		const session = await spawnTopLevelSession(settings, [capture]);
		await session.getToolByName("capture_promotion_context")!.execute("capture", {});
		return { session, ctx: await context.promise };
	}

	function observeAsyncResults(session: AgentSession, onResult: (id: string, text: string) => void) {
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		const enqueue = session.yieldQueue.enqueueWithReceipt.bind(session.yieldQueue);
		return vi.spyOn(session.yieldQueue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
			await enqueue(kind, entry);
			if (
				kind === "async-result" &&
				isRecord(entry) &&
				typeof entry.jobId === "string" &&
				typeof entry.result === "string"
			)
				onResult(entry.jobId, entry.result);
		});
	}

	it("promotes only the selected shell call when two sessions share a job manager and call ID", async () => {
		const { session, ctx } = await startPromotionSession({ "bash.autoBackground.thresholdMs": 60_000 });
		const sibling = await spawnSubagent(session, {
			"bash.autoBackground.enabled": true,
			"bash.autoBackground.thresholdMs": 60_000,
		});
		const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const index = new URL(request.url).pathname === "/selected" ? 0 : 1;
				reached[index].resolve();
				await release[index].promise;
				return new Response(index === 0 ? "selected-output\n" : "sibling-output\n");
			},
		});
		const manager = session.asyncJobManager!;
		const deliveries: Array<{ id: string; text: string }> = [];
		const observed = observeAsyncResults(session, (id, text) => deliveries.push({ id, text }));
		const callId = "same-call-id";
		const selected = session.getToolByName("bash")!.execute(callId, {
			command: `curl -fsS ${server.url}selected`,
			timeout: 0,
		});
		const other = sibling.getToolByName("bash")!.execute(callId, {
			command: `curl -fsS ${server.url}sibling`,
			timeout: 0,
		});
		try {
			expect(await Promise.race([Promise.all(reached.map(gate => gate.promise)), selected, other])).toEqual([
				undefined,
				undefined,
			]);
			expect(ctx.backgroundToolCall?.("wrong-call-id")).toBeUndefined();
			const jobId = ctx.backgroundToolCall?.(callId);
			if (!jobId) throw new Error("Expected a background job for the selected shell call");
			expect(ctx.backgroundToolCall(callId)).toBeUndefined();
			expect((await selected).details).toMatchObject({ async: { jobId, state: "running" } });
			expect(manager.getRunningJobs().map(job => job.id)).toEqual([jobId]);
			expect(deliveries).toEqual([]);

			release[1].resolve();
			expect((await other).content).toEqual([{ type: "text", text: expect.stringContaining("sibling-output") }]);
			release[0].resolve();
			await manager.waitForAll();
			await manager.drainDeliveries();
			expect(deliveries).toEqual([{ id: jobId, text: expect.stringContaining("selected-output") }]);
		} finally {
			for (const gate of release) gate.resolve();
			await Promise.allSettled([selected, other]);
			await manager.waitForAll();
			observed.mockRestore();
			await server.stop(true);
			await sibling.dispose();
			await session.dispose();
		}
	}, 15_000);

	it.each(["pty", "capacity", "disabled", "aborted"] as const)(
		"refuses exact-call shell promotion while the call is ineligible (%s)",
		async mode => {
			const { session, ctx } = await startPromotionSession({
				"async.maxJobs": 1,
				"bash.autoBackground.enabled": mode !== "disabled",
				"bash.autoBackground.thresholdMs": 60_000,
			});
			const manager = session.asyncJobManager!;
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const controller = new AbortController();
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch() {
					reached.resolve();
					await release.promise;
					return new Response("inline-output\n");
				},
			});
			if (mode === "capacity") {
				manager.register(
					"task",
					"occupies the execution slot",
					async () => {
						await release.promise;
						return "";
					},
					{ foreground: true },
				);
			}
			const id = "held-inline-shell";
			const running = session
				.getToolByName("bash")!
				.execute(id, { command: `curl -fsS ${server.url}`, timeout: 0, pty: mode === "pty" }, controller.signal);
			try {
				await expect(Promise.race([reached.promise, running])).resolves.toBeUndefined();
				if (mode === "aborted") controller.abort();
				expect(ctx.backgroundToolCall(id)).toBeUndefined();
				if (mode === "aborted") await expect(running).rejects.toThrow();
				else {
					release.resolve();
					const result = await running;
					expect(result.details).not.toHaveProperty("async");
					expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("inline-output") }]);
				}
				expect(ctx.backgroundToolCall(id)).toBeUndefined();
			} finally {
				release.resolve();
				controller.abort();
				await Promise.allSettled([running]);
				await manager.waitForAll();
				await server.stop(true);
				await session.dispose();
			}
		},
		15_000,
	);

	it.each(["finish", "cancel", "disabled"] as const)(
		"preserves Python promotion eligibility and its native outcome (%s)",
		async outcome => {
			const threshold = 47_123;
			const { session, ctx } = await startPromotionSession({
				"eval.autoBackground.enabled": outcome !== "disabled",
				"eval.autoBackground.thresholdMs": threshold,
			});
			const manager = session.asyncJobManager!;
			const notices: string[] = [];
			const observed = observeAsyncResults(session, (_id, text) => notices.push(text));
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const cancelled = Promise.withResolvers<void>();
			const availability = vi.spyOn(pythonBackend, "checkAvailability").mockResolvedValue({ ok: true });
			const backend = vi.spyOn(pythonBackend, "execute").mockImplementation(async (_code, options) => {
				options.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
				reached.resolve();
				await Promise.race([release.promise, cancelled.promise]);
				return {
					output: "python-output\n",
					exitCode: 0,
					cancelled: options.signal?.aborted ?? false,
					truncated: false,
					artifactId: undefined,
					totalLines: 1,
					totalBytes: 14,
					outputLines: 1,
					outputBytes: 14,
					displayOutputs: [],
				};
			});
			const timers = vi.spyOn(globalThis, "setTimeout");
			const callId = "held-python";
			const running = session
				.getToolByName("eval")!
				.execute(callId, { language: "py", code: "print(42)", timeout: 0 });
			try {
				await expect(Promise.race([reached.promise, running])).resolves.toBeUndefined();
				const timerCount = timers.mock.calls.length;
				const id = ctx.backgroundToolCall(callId);
				expect(timers).toHaveBeenCalledTimes(timerCount);
				if (outcome === "disabled") {
					expect(id).toBeUndefined();
					release.resolve();
					expect((await running).details).not.toHaveProperty("async");
					expect(notices).toEqual([]);
					return;
				}
				expect(id).toEqual(expect.any(String));
				expect((await running).details).toMatchObject({ async: { jobId: id, state: "running" } });
				expect(timers.mock.calls.filter(([, delay]) => delay === threshold)).toHaveLength(1);
				expect(manager.getJob(id!)?.status).toBe("running");
				expect(notices).toEqual([]);
				if (outcome === "cancel") {
					expect(manager.cancel(id!)).toBe(true);
					await cancelled.promise;
				} else release.resolve();
				await manager.waitForAll();
				await manager.drainDeliveries();
				expect(manager.getJob(id!)?.status).toBe(outcome === "cancel" ? "cancelled" : "completed");
				if (outcome === "finish") expect(notices).toEqual([expect.stringContaining("python-output")]);
				expect(ctx.backgroundToolCall(callId)).toBeUndefined();
			} finally {
				release.resolve();
				await Promise.allSettled([running]);
				await manager.waitForAll();
				timers.mockRestore();
				backend.mockRestore();
				availability.mockRestore();
				observed.mockRestore();
				await session.dispose();
			}
		},
		15_000,
	);

	it("clears a manager installed before a top-level session startup failure takes ownership", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-async-startup-failure-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, `project-${Snowflake.next()}`);
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		await expect(
			createAgentSession({
				cwd,
				agentDir,
				settings: Settings.isolated({ "bash.autoBackground.enabled": true }),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				modelRegistry: sharedModelRegistry,
				systemPrompt: () => {
					throw new Error("forced startup failure");
				},
			}),
		).rejects.toThrow("forced startup failure");

		expect(AsyncJobManager.instance()).toBeUndefined();

		const replacement = await spawnTopLevelSession();
		try {
			expect(AsyncJobManager.instance()).toBeDefined();
			expect(replacement.getAsyncJobSnapshot()).not.toBeNull();
		} finally {
			await replacement.dispose();
		}
	}, 60000);
});
