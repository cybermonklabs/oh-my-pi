import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { pythonBackend } from "@oh-my-pi/pi-coding-agent/eval";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("AsyncJobManager ownership across concurrent top-level sessions", () => {
	// One network-free registry for every session: manager ownership is independent of model resolution.
	const kit = new LeanSessionKit("@pi-sdk-async-singleton-");
	const spawn = (extensions: ExtensionFactory[] = []) =>
		kit.start({ settings: Settings.isolated({ "bash.autoBackground.enabled": true }), extensions });

	afterEach(async () => {
		await kit.disposeSessions();
		AsyncJobManager.resetForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/** Starts a subagent with the root's job manager, as the task executor does. */
	function spawnSubagent(root: AgentSession) {
		return kit.start({
			parentTaskPrefix: "0-Sub",
			taskDepth: 1,
			agentId: "0-Sub",
			asyncJobManager: root.asyncJobManager,
		});
	}

	/** Registers jobs owned by this agent that run until `release` settles. */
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
		const root = await kit.start({ settings: Settings.isolated({ "async.maxJobs": 0 }) });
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
		const root = await kit.start({ settings: Settings.isolated({ "async.maxJobs": 101 }) });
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
		const root = await spawn();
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

	it("does not cancel the primary session's running jobs when a secondary session disposes (#1923)", async () => {
		const primary = await spawn();
		const manager = AsyncJobManager.instance()!;
		const release = Promise.withResolvers<string>();
		const jobId = manager.register(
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

		const secondary = await spawn();
		expect(secondary.getAsyncJobSnapshot()?.running.some(job => job.id === jobId)).toBe(false);
		await secondary.dispose();

		expect(manager.getJob(jobId)?.status).toBe("running");
		release.resolve("done");
		await manager.waitForAll();
	}, 60000);

	it("exposes the owning session's jobs through a production extension context", async () => {
		let observed: AsyncJobSnapshot | null | undefined;
		const session = await spawn([
			pi =>
				pi.registerTool({
					name: "capture_async_job_snapshot",
					label: "Capture async job snapshot",
					description: "Capture the session-owned async job snapshot for this test.",
					parameters: type({}),
					approval: "read",
					async execute(_id, _params, _signal, _onUpdate, ctx) {
						observed = ctx.getAsyncJobSnapshot();
						return { content: [{ type: "text", text: "captured" }] };
					},
				}),
		]);
		const manager = AsyncJobManager.instance()!;
		const release = Promise.withResolvers<string>();
		const jobId = manager.register("bash", "extension snapshot test", () => release.promise, { ownerId: "Main" });
		try {
			await session.getToolByName("capture_async_job_snapshot")!.execute("call-snapshot", {});
			expect(observed?.running.some(job => job.id === jobId)).toBe(true);
		} finally {
			release.resolve("done");
			await manager.waitForAll();
		}
	}, 60000);

	async function startPromotionSession(settings: Record<string, unknown> = {}) {
		const captured = Promise.withResolvers<ExtensionContext>();
		const session = await kit.start({
			settings: Settings.isolated({
				"bash.autoBackground.enabled": true,
				"bash.autoBackground.thresholdMs": 60_000,
				"eval.autoBackground.enabled": true,
				"eval.autoBackground.thresholdMs": 60_000,
				...settings,
			}),
			extensions: [
				pi =>
					pi.registerTool({
						name: "capture_promotion_context",
						label: "Capture promotion context",
						description: "Capture the extension context for this test.",
						parameters: type({}),
						approval: "read",
						async execute(_id, _params, _signal, _onUpdate, ctx) {
							captured.resolve(ctx);
							return { content: [{ type: "text", text: "captured" }] };
						},
					}),
			],
		});
		await session.getToolByName("capture_promotion_context")!.execute("capture", {});
		return { session, ctx: await captured.promise };
	}

	it("promotes only the selected shell call when two sessions share a job manager and call ID", async () => {
		const { session, ctx } = await startPromotionSession();
		const sibling = await spawnSubagent(session);
		const manager = session.asyncJobManager!;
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
		const deliveries: Array<{ id: string; text: string }> = [];
		const unregister = manager.registerDeliverySink(session.getAgentId()!, async (id, text) => {
			deliveries.push({ id, text });
		});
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
			const reachedBoth = await Promise.race([Promise.all(reached.map(gate => gate.promise)), selected, other]);
			expect(reachedBoth).toEqual([undefined, undefined]);
			expect(ctx.backgroundToolCall?.("wrong-call-id")).toBeUndefined();
			const jobId = ctx.backgroundToolCall?.(callId);
			expect(jobId).toEqual(expect.any(String));
			expect(ctx.backgroundToolCall(callId)).toBeUndefined();
			const foreground = await selected;
			expect(foreground.details).toMatchObject({ async: { jobId, state: "running" } });
			const jobNotices = foreground.content.flatMap(block => (block.type === "text" ? block.text.split("\n") : []));
			expect(jobNotices.filter(line => line.includes(jobId!))).toHaveLength(1);
			expect(manager.getRunningJobs().map(job => job.id)).toEqual([jobId!]);
			expect(deliveries).toEqual([]);

			release[1].resolve();
			expect((await other).content).toEqual([{ type: "text", text: expect.stringContaining("sibling-output") }]);
			release[0].resolve();
			await manager.getJob(jobId!)?.promise;
			await manager.drainDeliveries();
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]).toMatchObject({ id: jobId, text: expect.stringContaining("selected-output") });
			expect(ctx.backgroundToolCall(callId)).toBeUndefined();

			const lateRequests: Array<string | undefined> = [];
			const inline = await session
				.getToolByName("bash")!
				.execute("settling-call", { command: "printf already-finished" }, undefined, update => {
					if (update.details && typeof update.details === "object" && "wallTimeMs" in update.details) {
						lateRequests.push(ctx.backgroundToolCall("settling-call"));
					}
				});
			expect(lateRequests).toEqual([undefined]);
			expect(inline.details).not.toHaveProperty("async");
		} finally {
			for (const gate of release) gate.resolve();
			await Promise.allSettled([selected, other]);
			await manager.waitForAll();
			unregister();
			await server.stop(true);
		}
	}, 15000);

	it.each(["finish", "cancel", "disabled", "stopped"] as const)(
		"respects Python auto-background eligibility and preserves the cell's outcome (%s)",
		async outcome => {
			const nativeThreshold = 47_123;
			const { session, ctx } = await startPromotionSession({
				"async.maxJobs": 1,
				"eval.autoBackground.enabled": outcome !== "disabled",
				"eval.autoBackground.thresholdMs": nativeThreshold,
			});
			const manager = session.asyncJobManager!;
			const deliveries: string[] = [];
			const unregister = manager.registerDeliverySink(session.getAgentId()!, async (_id, text) => {
				deliveries.push(text);
			});
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const cancelled = Promise.withResolvers<void>();
			const probe = vi.spyOn(pythonBackend, "checkAvailability").mockResolvedValue({ ok: true });
			const backend = vi.spyOn(pythonBackend, "execute").mockImplementation(async (_code, options) => {
				options.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
				reached.resolve();
				await Promise.race([release.promise, cancelled.promise]);
				return {
					output: "python-output\n",
					exitCode: 0,
					cancelled: options.signal?.aborted ?? false,
					truncated: false,
					totalLines: 1,
					totalBytes: 14,
					outputLines: 1,
					outputBytes: 14,
					displayOutputs: [],
				};
			});
			const timers = vi.spyOn(globalThis, "setTimeout");
			const callId = "python-cell";
			const running = session
				.getToolByName("eval")!
				.execute(callId, { language: "py", code: "print(42)", timeout: 0 });
			try {
				await expect(Promise.race([reached.promise, running])).resolves.toBeUndefined();
				if (outcome === "disabled") {
					expect(ctx.backgroundToolCall(callId)).toBeUndefined();
					expect(manager.atCapacity).toBe(false);
					release.resolve();
					const inline = await running;
					expect(inline.details).not.toHaveProperty("async");
					expect(inline.content).toEqual([{ type: "text", text: expect.stringContaining("python-output") }]);
					return;
				}
				if (outcome === "stopped") {
					// The stopped cell still unwinds here: its job has not settled.
					session.abortEval();
					expect(ctx.backgroundToolCall(callId)).toBeUndefined();
					expect((await running).details).not.toHaveProperty("async");
					await manager.waitForAll();
					await manager.drainDeliveries();
					expect(manager.getAllJobs()).toEqual([]);
					expect(deliveries).toEqual([]);
					return;
				}
				const timerCount = timers.mock.calls.length;
				const jobId = ctx.backgroundToolCall(callId);
				expect(timers).toHaveBeenCalledTimes(timerCount);
				expect(jobId).toEqual(expect.any(String));
				expect((await running).details).toMatchObject({ async: { jobId, state: "running" } });
				expect(timers.mock.calls.filter(([, delay]) => delay === nativeThreshold)).toHaveLength(1);
				const job = manager.getJob(jobId!);
				expect(job?.status).toBe("running");
				expect(deliveries).toEqual([]);
				if (outcome === "cancel") {
					expect(ctx.cancelAsyncJob(jobId!)).toBe(true);
					await cancelled.promise;
					await job?.promise;
					expect(job?.status).toBe("cancelled");
				} else {
					release.resolve();
					await job?.promise;
					await manager.drainDeliveries();
					expect(deliveries).toEqual([expect.stringContaining("python-output")]);
				}
				expect(ctx.backgroundToolCall(callId)).toBeUndefined();
			} finally {
				release.resolve();
				await Promise.allSettled([running]);
				await manager.waitForAll();
				unregister();
				timers.mockRestore();
				backend.mockRestore();
				probe.mockRestore();
			}
		},
		15000,
	);

	it.each(["pty", "capacity", "disabled", "aborted"] as const)(
		"leaves a live shell call inline when promotion is unavailable (%s)",
		async mode => {
			const { session, ctx } = await startPromotionSession({
				"async.maxJobs": 1,
				"bash.autoBackground.enabled": mode !== "disabled",
			});
			const manager = session.asyncJobManager!;
			const release = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			if (mode === "capacity") {
				manager.register(
					"bash",
					"occupied slot",
					async () => {
						await release.promise;
						return "";
					},
					{ foreground: true },
				);
			}
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch() {
					reached.resolve();
					await release.promise;
					return new Response("inline-output\n");
				},
			});
			const callId = "unsupported-shell";
			const controller = new AbortController();
			const running = session
				.getToolByName("bash")!
				.execute(
					callId,
					{ command: `curl -fsS ${server.url}`, timeout: 0, pty: mode === "pty" },
					controller.signal,
				);
			try {
				await expect(Promise.race([reached.promise, running])).resolves.toBeUndefined();
				if (mode === "aborted") controller.abort();
				expect(ctx.backgroundToolCall(callId)).toBeUndefined();
				if (mode === "aborted") {
					await expect(running).rejects.toThrow();
				} else {
					expect(manager.atCapacity).toBe(mode === "capacity");
					release.resolve();
					const result = await running;
					expect(result.details).not.toHaveProperty("async");
					expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("inline-output") }]);
				}
				expect(ctx.backgroundToolCall(callId)).toBeUndefined();
			} finally {
				release.resolve();
				controller.abort();
				await Promise.allSettled([running]);
				await manager.waitForAll();
				await server.stop(true);
			}
		},
		15000,
	);

	it("leaves Bash in the foreground while a plan proposal awaits the user's verdict", async () => {
		const { session, ctx } = await startPromotionSession();
		const proposed = Promise.withResolvers<void>();
		const verdict = Promise.withResolvers<void>();
		session.setPlanProposalHandler(async title => {
			proposed.resolve();
			await verdict.promise;
			return { content: [{ type: "text", text: `approved ${title}` }] };
		});
		const callId = "awaiting-plan-verdict";
		const running = session
			.getToolByName("bash")!
			.execute(callId, { command: "propose my-plan" }, undefined, undefined, {
				sessionManager: ctx.sessionManager,
				modelRegistry: ctx.modelRegistry,
				model: ctx.model,
				isIdle: () => false,
				hasQueuedMessages: () => false,
				abort: () => {},
			});
		try {
			await expect(Promise.race([proposed.promise, running])).resolves.toBeUndefined();
			expect(ctx.backgroundToolCall?.(callId)).toBeUndefined();
			verdict.resolve();
			const result = await running;
			expect(result.details).not.toHaveProperty("async");
			expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("approved my-plan") }]);
		} finally {
			verdict.resolve();
			await Promise.allSettled([running]);
		}
	}, 15000);

	it.each(["before", "after"] as const)(
		"honors cancellation %s promoting a live shell call",
		async order => {
			const { session, ctx } = await startPromotionSession();
			const manager = session.asyncJobManager!;
			const release = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch() {
					reached.resolve();
					await release.promise;
					return new Response("gate released");
				},
			});
			const callId = "cancel-shell";
			const abort = new AbortController();
			const running = session.getToolByName("bash")!.execute(
				callId,
				{
					command: `curl -fsS ${server.url}`,
					timeout: 0,
				},
				abort.signal,
			);
			try {
				await expect(Promise.race([reached.promise, running])).resolves.toBeUndefined();
				if (order === "before") {
					abort.abort();
					expect(ctx.backgroundToolCall(callId)).toBeUndefined();
					await expect(running).rejects.toThrow();
					expect(manager.getAllJobs()).toEqual([]);
				} else {
					const jobId = ctx.backgroundToolCall(callId);
					expect(jobId).toEqual(expect.any(String));
					expect((await running).details).toMatchObject({ async: { jobId, state: "running" } });
					const job = manager.getJob(jobId!);
					expect(ctx.cancelAsyncJob(jobId!)).toBe(true);
					await job?.promise;
					expect(job?.status).toBe("cancelled");
					expect(job?.resultText).toBeUndefined();
					expect(ctx.backgroundToolCall(callId)).toBeUndefined();
				}
			} finally {
				release.resolve();
				abort.abort();
				await Promise.allSettled([running]);
				await manager.waitForAll();
				await server.stop(true);
			}
		},
		15000,
	);

	it("clears a manager installed before a top-level session startup failure takes ownership", async () => {
		await expect(
			kit.create({
				settings: Settings.isolated({ "bash.autoBackground.enabled": true }),
				systemPrompt: () => {
					throw new Error("forced startup failure");
				},
			}),
		).rejects.toThrow("forced startup failure");
		expect(AsyncJobManager.instance()).toBeUndefined();

		const replacement = await spawn();
		expect(AsyncJobManager.instance()).toBeDefined();
		expect(replacement.getAsyncJobSnapshot()).not.toBeNull();
	}, 60000);
});
